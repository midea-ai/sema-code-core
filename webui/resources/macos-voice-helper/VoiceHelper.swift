import Foundation
import AppKit
import AVFoundation
import Speech
import Darwin

// macOS 内置语音识别辅助进程：
// 由宿主经 LaunchServices 以独立 App 启动（使 TCC 能读取本 App 的权限用途描述），
// 通过 --socket 指定的 Unix Socket 以 NDJSON 输出事件，并接收 stop / cancel 指令：
//   {"type":"pid","pid":123}
//   {"type":"status","stage":"permissions"}
//   {"type":"listening"}
//   {"type":"partial","text":"..."}   // 实时结果，整体文本覆盖前一次
//   {"type":"level","value":0.42}     // 当前音量（0~1），约 12.5fps（80ms 峰值聚合）
//   {"type":"final","text":"..."}     // 结束时的最终文本
//   {"type":"error","code":"...","message":"..."}
//   {"type":"done"}

var outputFd: Int32 = -1
var session: VoiceSession? = nil
var stopRequested = false
var signalSources: [DispatchSourceSignal] = []
var socketSource: DispatchSourceRead? = nil
var contextualTerms: [String] = []

func emit(_ payload: [String: Any]) {
    guard outputFd >= 0,
          let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
          let line = String(data: data, encoding: .utf8) else { return }
    let bytes = Array((line + "\n").utf8)
    bytes.withUnsafeBufferPointer { buffer in
        guard let base = buffer.baseAddress else { return }
        var offset = 0
        while offset < buffer.count {
            let written = write(outputFd, base.advanced(by: offset), buffer.count - offset)
            if written < 0 {
                if errno == EINTR { continue }
                break
            }
            if written == 0 { break }
            offset += written
        }
    }
}

func fail(_ code: String, _ message: String) -> Never {
    emit(["type": "error", "code": code, "message": message])
    emit(["type": "done"])
    exit(1)
}

/// 拼接分段转写文本：仅在西文词尾与词首之间自动补空格，不强插中文标点
func joinSegments(_ base: String, _ segment: String) -> String {
    let trimmedBase = base.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedSeg = segment.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmedBase.isEmpty { return trimmedSeg }
    if trimmedSeg.isEmpty { return trimmedBase }
    guard let last = trimmedBase.unicodeScalars.last, let first = trimmedSeg.unicodeScalars.first else {
        return trimmedBase + trimmedSeg
    }
    if last.isASCII && first.isASCII {
        let lastNeedsSpace = CharacterSet.alphanumerics.contains(last) || ".,!?;:)".unicodeScalars.contains(last)
        let firstIsWord = CharacterSet.alphanumerics.contains(first)
        return (lastNeedsSpace && firstIsWord) ? (trimmedBase + " " + trimmedSeg) : (trimmedBase + trimmedSeg)
    }
    return trimmedBase + trimmedSeg
}

/// 归一化用于比较的文本：去空白、去标点、转小写
func normalizeForComparison(_ s: String) -> String {
    String(s.lowercased().unicodeScalars.filter {
        !CharacterSet.whitespacesAndNewlines.contains($0)
            && !CharacterSet.punctuationCharacters.contains($0)
    })
}

/// 判断 source 的字符是否大部分按顺序出现在 target 中（用于识别实时同音字/首字纠错）
func orderedOverlapRatio(_ source: String, in target: String) -> Double {
    guard !source.isEmpty else { return 0 }
    var matched = 0
    var tIdx = target.startIndex
    for ch in source {
        var scan = tIdx
        while scan < target.endIndex {
            if target[scan] == ch {
                matched += 1
                tIdx = target.index(after: scan)
                break
            }
            scan = target.index(after: scan)
        }
    }
    return Double(matched) / Double(source.count)
}

/// 判断新到的转写结果是否为本机 Speech 在停顿后重置出的「新一句话」：
/// macOS 本机识别在停顿后常在同一 task 内重置 formattedString 而不触发 isFinal，
/// 检测到新语句时先提交旧句再追加，避免丢失停顿前的文本。
func isNewUtterance(
    prevText: String,
    newText: String,
    sawEmpty: Bool,
    prevFinalized: Bool,
    newFinalized: Bool,
    elapsed: TimeInterval
) -> Bool {
    let prevNorm = normalizeForComparison(prevText)
    let newNorm = normalizeForComparison(newText)
    guard !prevNorm.isEmpty, !newNorm.isEmpty else { return false }

    // 1. 同一句的延续或仅增删标点/大小写
    if newNorm == prevNorm || newNorm.hasPrefix(prevNorm) {
        return false
    }

    // 2. 两次结果之间收到过空串（本机识别停顿重置缓冲）
    if sawEmpty {
        return true
    }

    let pCount = prevNorm.count
    let nCount = newNorm.count
    let overlap = orderedOverlapRatio(prevNorm, in: newNorm)

    // 3. 上一次结果已全部定稿，且新结果开启了未定稿片段或重合度较低
    if prevFinalized {
        if !newFinalized { return true }
        return !(overlap >= 0.7 && nCount >= pCount)
    }

    // 4. 停顿后文本明显变短或几乎无重合（引擎清空旧句重新识别）
    if elapsed >= 0.6 && pCount >= 4 && nCount < pCount && (pCount - nCount >= 3 || nCount * 2 <= pCount) {
        return true
    }
    if elapsed >= 0.8 && overlap < 0.25 {
        return true
    }

    return false
}

/// 判断是否为「系统未开启听写/Siri」导致的识别拒绝
func isDictationDisabledError(_ error: Error) -> Bool {
    let nsError = error as NSError
    let lower = error.localizedDescription.lowercased()
    if lower.contains("dictation") && lower.contains("disabled") { return true }
    if lower.contains("听写") && (lower.contains("停用") || lower.contains("关闭") || lower.contains("未启用")) { return true }
    // kAFAssistantErrorDomain: 1101/1107 常见于听写/Siri 被关闭
    if nsError.domain == "kAFAssistantErrorDomain" && (nsError.code == 1101 || nsError.code == 1107) {
        return true
    }
    return false
}

final class VoiceSession {
    private let recognizer: SFSpeechRecognizer
    private let audioEngine = AVAudioEngine()
    private let lock = NSLock()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var generation = 0
    private var committedText = ""
    private var partialText = ""
    private var partialFinalized = false
    private var sawEmptySinceLastPartial = false
    private var lastPartialAt: CFAbsoluteTime = 0
    private var lastEmitted = ""
    private var stopping = false
    private var finished = false
    private var restartCount = 0
    private var lastErrorAt: Date?
    private var stopDelayTimer: DispatchWorkItem?
    private var stopTimer: DispatchWorkItem?
    private var restartTimer: DispatchWorkItem?
    private var tapInstalled = false
    private var pendingError: [String: Any]?
    private var configObserver: NSObjectProtocol?
    /// 音量上报节流与峰值聚合（仅音频采集线程读写）：每 80ms 上报一次区间峰值，匹配前端 100ms 柱子步进
    private var lastLevelAt: CFAbsoluteTime = 0
    private var peakLevelSinceEmit: Float = 0
    /// 最近约 1.5 秒的 RMS 样本（仅音频采集线程读写），取最小值作为环境底噪
    private var recentRms: [Float] = []

    init(recognizer: SFSpeechRecognizer) {
        self.recognizer = recognizer
    }

    func start() {
        do {
            try startAudio()
            observeAudioConfigChanges()
            emit(["type": "listening"])
        } catch {
            fail("audio_start_failed", error.localizedDescription)
        }
    }

    private func startAudio() throws {
        guard recognizer.isAvailable else {
            throw NSError(domain: "VoiceHelper", code: 1, userInfo: [NSLocalizedDescriptionKey: "Speech recognizer is not available"])
        }
        let input = audioEngine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw NSError(domain: "VoiceHelper", code: 2, userInfo: [NSLocalizedDescriptionKey: "No audio input device"])
        }
        if task == nil {
            startTask()
        }
        installInputTap(on: input, format: format)
        audioEngine.prepare()
        try audioEngine.start()
    }

    private func installInputTap(on input: AVAudioInputNode, format: AVAudioFormat) {
        if tapInstalled {
            input.removeTap(onBus: 0)
            tapInstalled = false
        }
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            guard let self = self else { return }
            self.lock.lock()
            let current = self.request
            self.lock.unlock()
            current?.append(buffer)
            self.emitAudioLevel(from: buffer)
        }
        tapInstalled = true
    }

    /// 采集每帧音量并在 80ms 窗口内取峰值上报（约 12.5fps），减少 IPC 流量同时保证前端 100ms 柱子不漏峰
    private func emitAudioLevel(from buffer: AVAudioPCMBuffer) {
        let level = computeLevel(from: buffer)
        if level > peakLevelSinceEmit {
            peakLevelSinceEmit = level
        }
        let now = CFAbsoluteTimeGetCurrent()
        if now - lastLevelAt < 0.08 { return }
        lastLevelAt = now
        let toEmit = peakLevelSinceEmit
        peakLevelSinceEmit = 0
        DispatchQueue.main.async {
            emit(["type": "level", "value": Double(toEmit)])
        }
    }

    private func computeLevel(from buffer: AVAudioPCMBuffer) -> Float {
        let frames = Int(buffer.frameLength)
        guard frames > 0 else { return 0 }
        var rms: Float = 0
        if let channel = buffer.floatChannelData?[0] {
            var sum: Float = 0
            for i in 0..<frames {
                let sample = channel[i]
                sum += sample * sample
            }
            rms = sqrt(sum / Float(frames))
        } else if let channel = buffer.int16ChannelData?[0] {
            var sum: Float = 0
            for i in 0..<frames {
                let sample = Float(channel[i]) / 32768
                sum += sample * sample
            }
            rms = sqrt(sum / Float(frames))
        }
        // 自适应底噪：取最近约 1.5 秒 RMS 的最小值，人声间隙会不断把底噪拉回真实水平
        recentRms.append(rms)
        if recentRms.count > 45 { recentRms.removeFirst() }
        let noiseFloor = recentRms.min() ?? rms
        // 明显高于底噪才视为有声：杂音压在圆点，人声按超出门限的幅度拉开长短对比
        let threshold = noiseFloor * 1.6 + 0.006
        if rms <= threshold { return 0 }
        return min(1, sqrt(rms - threshold) * 3.0)
    }

    /// 录音途中音频设备变更时直接保留已有文本并正常收尾退出，不做复杂热重绑
    private func observeAudioConfigChanges() {
        configObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: audioEngine,
            queue: .main
        ) { [weak self] _ in
            guard let self = self, !self.stopping, !self.finished else { return }
            self.finish()
        }
    }

    private func startTask() {
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        // 只用 macOS 内置（本机）识别模型，不把音频发到 Apple 服务器
        req.requiresOnDeviceRecognition = true
        req.taskHint = .dictation
        if !contextualTerms.isEmpty {
            req.contextualStrings = contextualTerms
        }
        if #available(macOS 13.0, *) {
            req.addsPunctuation = true
        }
        lock.lock()
        request = req
        generation += 1
        let gen = generation
        lock.unlock()
        let newTask = recognizer.recognitionTask(with: req) { [weak self] result, error in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.lock.lock()
                let isCurrent = self.generation == gen
                self.lock.unlock()
                if !isCurrent { return }
                self.handle(result: result, error: error)
            }
        }
        lock.lock()
        task = newTask
        lock.unlock()
    }

    private func commitPartial() {
        if !partialText.isEmpty {
            committedText = joinSegments(committedText, partialText)
            partialText = ""
        }
        partialFinalized = false
        sawEmptySinceLastPartial = false
        lastPartialAt = 0
    }

    private func handle(result: SFSpeechRecognitionResult?, error: Error?) {
        if finished { return }
        if let result = result {
            restartCount = 0
            lastErrorAt = nil
            let text = result.bestTranscription.formattedString
            if text.isEmpty {
                // 静音超时/停顿重置瞬间 Speech 可能回调空串：保留已识别文本，并标记后续新文本应追加
                if !partialText.isEmpty {
                    sawEmptySinceLastPartial = true
                }
            } else {
                let now = CFAbsoluteTimeGetCurrent()
                let segments = result.bestTranscription.segments
                // 仅当全部 segment 都有置信度时才视为整句已定稿，避免句中部分词先定稿时误冻结后续纠错
                let allFinalized = !segments.isEmpty && segments.allSatisfy { $0.confidence > 0 }
                let elapsed = lastPartialAt > 0 ? (now - lastPartialAt) : 0

                if !partialText.isEmpty && isNewUtterance(
                    prevText: partialText,
                    newText: text,
                    sawEmpty: sawEmptySinceLastPartial,
                    prevFinalized: partialFinalized,
                    newFinalized: allFinalized,
                    elapsed: elapsed
                ) {
                    commitPartial()
                }

                partialText = text
                sawEmptySinceLastPartial = false
                partialFinalized = allFinalized
                lastPartialAt = now
            }
            if result.isFinal {
                commitPartial()
                emitText(final: false)
                if stopping {
                    finish()
                } else {
                    restartTask()
                }
            } else {
                emitText(final: false)
            }
            return
        }
        guard let error = error else { return }
        if stopping {
            finish()
            return
        }
        let description = error.localizedDescription
        if isDictationDisabledError(error) {
            pendingError = ["type": "error", "code": "dictation_disabled", "message": description]
            finish(withError: true)
            return
        }
        // 静音/超时等可恢复错误：保留已有 partialText，自动重启识别任务继续监听；
        // 若 2 秒内连续失败超过 3 次，判定为不可恢复错误并退出
        commitPartial()
        let now = Date()
        if let prev = lastErrorAt, now.timeIntervalSince(prev) < 2.0 {
            restartCount += 1
        } else {
            restartCount = 1
        }
        lastErrorAt = now
        if restartCount > 3 {
            pendingError = ["type": "error", "code": "recognition_failed", "message": description]
            finish(withError: true)
            return
        }
        restartTimer?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self = self, !self.stopping, !self.finished else { return }
            self.restartTimer = nil
            self.restartTask()
        }
        restartTimer = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15, execute: work)
    }

    private func restartTask() {
        if stopping || finished { return }
        restartTimer?.cancel()
        restartTimer = nil
        commitPartial()
        lock.lock()
        let oldTask = task
        let oldRequest = request
        task = nil
        request = nil
        lock.unlock()
        oldRequest?.endAudio()
        oldTask?.cancel()
        startTask()
    }

    private func emitText(final: Bool) {
        let text = joinSegments(committedText, partialText)
        if !final && text == lastEmitted { return }
        lastEmitted = text
        emit(["type": final ? "final" : "partial", "text": text])
    }

    func stop() {
        if finished || stopping { return }
        stopping = true
        restartTimer?.cancel()
        restartTimer = nil
        // 延迟 150ms 再停麦，避免点击停止瞬间截断最后一个字的尾音
        let tailWork = DispatchWorkItem { [weak self] in
            guard let self = self, !self.finished else { return }
            self.stopDelayTimer = nil
            self.stopAudioInput()
            self.lock.lock()
            let current = self.request
            let hasTask = self.task != nil
            self.lock.unlock()
            if current == nil || !hasTask {
                self.finish()
                return
            }
            current?.endAudio()
            // 等系统给出 final 结果；超时则用已有文本收尾
            let work = DispatchWorkItem { [weak self] in
                self?.finish()
            }
            self.stopTimer = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: work)
        }
        stopDelayTimer = tailWork
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15, execute: tailWork)
    }

    /// 被其他窗口的新听写抢占时：立即释放麦克风并输出已识别文本正常退出，不报异常
    func finishImmediately() {
        finish(withError: false)
    }

    func abortImmediately() -> Never {
        finished = true
        stopDelayTimer?.cancel()
        stopTimer?.cancel()
        restartTimer?.cancel()
        stopAudioInput()
        if let obs = configObserver {
            NotificationCenter.default.removeObserver(obs)
            configObserver = nil
        }
        lock.lock()
        let currentTask = task
        let currentRequest = request
        task = nil
        request = nil
        lock.unlock()
        currentRequest?.endAudio()
        currentTask?.cancel()
        exit(0)
    }

    private func stopAudioInput() {
        if audioEngine.isRunning {
            audioEngine.stop()
        }
        if tapInstalled {
            audioEngine.inputNode.removeTap(onBus: 0)
            tapInstalled = false
        }
    }

    private func finish(withError: Bool = false) {
        if finished { return }
        finished = true
        stopDelayTimer?.cancel()
        stopDelayTimer = nil
        stopTimer?.cancel()
        stopTimer = nil
        restartTimer?.cancel()
        restartTimer = nil
        if let obs = configObserver {
            NotificationCenter.default.removeObserver(obs)
            configObserver = nil
        }
        stopAudioInput()
        emitText(final: true)
        if let error = pendingError {
            emit(error)
            pendingError = nil
        }
        lock.lock()
        let currentTask = task
        task = nil
        request = nil
        lock.unlock()
        currentTask?.cancel()
        emit(["type": "done"])
        exit(withError ? 1 : 0)
    }
}

func readOption(_ name: String) -> String? {
    let args = CommandLine.arguments
    if let idx = args.firstIndex(of: name), idx + 1 < args.count {
        let value = args[idx + 1].trimmingCharacters(in: .whitespacesAndNewlines)
        if !value.isEmpty { return value }
    }
    return nil
}

func connectSocket(_ path: String) -> Int32? {
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return nil }
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let pathBytes = Array(path.utf8)
    let maxLen = MemoryLayout.size(ofValue: addr.sun_path)
    guard pathBytes.count < maxLen else {
        close(fd)
        return nil
    }
    withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
        ptr.withMemoryRebound(to: CChar.self, capacity: maxLen) { dst in
            for (index, byte) in pathBytes.enumerated() {
                dst[index] = CChar(bitPattern: byte)
            }
            dst[pathBytes.count] = 0
        }
    }
    let rc = withUnsafePointer(to: &addr) { ptr -> Int32 in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
            connect(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }
    if rc != 0 {
        close(fd)
        return nil
    }
    return fd
}

func requestGracefulStop() {
    stopRequested = true
    if let active = session {
        active.stop()
    } else {
        exit(0)
    }
}

func preemptAndFinish() {
    stopRequested = true
    if let active = session {
        active.finishImmediately()
    } else {
        emit(["type": "done"])
        exit(0)
    }
}

func abortNow() -> Never {
    if let active = session {
        active.abortImmediately()
    }
    exit(0)
}

/// 跨 VS Code 窗口互斥：通知其他正在运行的 VoiceHelper 立即提交已识别文本并退出
func preemptOtherInstances() {
    let myPid = getpid()
    let bundleId = Bundle.main.bundleIdentifier ?? "com.semacode.voicehelper"
    for app in NSRunningApplication.runningApplications(withBundleIdentifier: bundleId) {
        let pid = app.processIdentifier
        if pid > 0 && pid != myPid {
            kill(pid, SIGUSR1)
        }
    }
}

func watchSocket(_ fd: Int32) {
    let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .main)
    source.setEventHandler {
        var buffer = [UInt8](repeating: 0, count: 256)
        let count = read(fd, &buffer, buffer.count)
        if count < 0 {
            if errno == EINTR || errno == EAGAIN { return }
            abortNow()
        }
        if count == 0 {
            // 宿主断开连接（关闭/崩溃/强切会话）：立即清理退出
            abortNow()
        }
        let text = String(decoding: buffer[0..<count], as: UTF8.self)
        if text.contains("cancel") {
            abortNow()
        } else if text.contains("stop") {
            requestGracefulStop()
        }
    }
    source.resume()
    socketSource = source
}

func installSignalHandlers() {
    // SIGTERM / SIGINT 视为强制终止，立即释放麦克风并退出
    for sig in [SIGTERM, SIGINT] {
        signal(sig, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
        source.setEventHandler { abortNow() }
        source.resume()
        signalSources.append(source)
    }
    // SIGUSR1 表示被其他窗口的新听写抢占：保留已识别文本并优雅退出
    signal(SIGUSR1, SIG_IGN)
    let preemptSource = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main)
    preemptSource.setEventHandler { preemptAndFinish() }
    preemptSource.resume()
    signalSources.append(preemptSource)
}

func startRecognitionSession() {
    if stopRequested { exit(0) }
    // 直接使用 macOS 系统默认语音语言，不再强制跟随 VS Code 界面语言
    guard let recognizer = SFSpeechRecognizer() else {
        fail("locale_unavailable", "Unsupported system speech locale")
    }
    guard recognizer.supportsOnDeviceRecognition else {
        fail("on_device_unavailable", "On-device speech recognition is unavailable for system locale: \(recognizer.locale.identifier)")
    }
    let newSession = VoiceSession(recognizer: recognizer)
    session = newSession
    if stopRequested {
        newSession.stop()
        return
    }
    newSession.start()
}

func parseContextualTerms(_ raw: String?) -> [String] {
    guard let raw = raw, !raw.isEmpty else { return [] }
    if let data = raw.data(using: .utf8),
       let arr = try? JSONSerialization.jsonObject(with: data) as? [String] {
        return arr.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    }
    return raw.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
}

signal(SIGPIPE, SIG_IGN)

contextualTerms = parseContextualTerms(readOption("--hints"))
guard let socketPath = readOption("--socket"), let fd = connectSocket(socketPath) else {
    exit(1)
}
outputFd = fd
watchSocket(fd)
emit(["type": "pid", "pid": getpid()])

installSignalHandlers()
preemptOtherInstances()
emit(["type": "status", "stage": "permissions"])

// 串行请求权限（先麦克风再语音识别），避免首次使用时两个系统权限弹窗叠在一起
AVCaptureDevice.requestAccess(for: .audio) { micGranted in
    DispatchQueue.main.async {
        if stopRequested { exit(0) }
        guard micGranted else {
            fail("mic_denied", "Microphone access denied")
        }
        SFSpeechRecognizer.requestAuthorization { status in
            DispatchQueue.main.async {
                if stopRequested { exit(0) }
                guard status == .authorized else {
                    fail("speech_denied", "Speech recognition authorization status: \(status.rawValue)")
                }
                startRecognitionSession()
            }
        }
    }
}

dispatchMain()

import * as fs from 'fs';
import * as path from 'path';
import { getDayTimeString, getCurrentLocalTimeString, nowMillis, getTimeString } from './time';
import { SERVICE_LOG_FILES_RETAIN_COUNT } from '../conf/config';
import { getLogsDir } from './savePath';

export type LogLevel = 'none' | 'debug' | 'info' | 'warn' | 'error';

// 日志级别优先级映射
const LOG_LEVELS: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
  none: 999 // 最高级别，禁用所有日志
};

// 全局配置
let globalLogLevel: LogLevel = 'info';

// 清理日志文件的时间间隔（毫秒）
let lastCleanupTime: number = 0;
const CLEANUP_INTERVAL = 60 * 60 * 1000; // 1小时

/**
 * 设置全局日志级别
 */
export const setLogLevel = (level: LogLevel = 'info'): void => {
  globalLogLevel = level;
};

/**
 * 判断是否应该记录该级别的日志
 */
const shouldLog = (level: LogLevel): boolean => {
  return LOG_LEVELS[level] >= LOG_LEVELS[globalLogLevel];
};

/** 当前是否输出 debug 级日志：调用方据此决定是否拼装昂贵的日志内容（如整份历史序列化） */
export const isDebugLogEnabled = (): boolean => shouldLog('debug');

// 当天日志文件路径缓存：目录只建一次，不逐行 existsSync + mkdir
let cachedLogFile: { day: string; path: string } | null = null;

/**
 * 获取当前日期的日志文件路径
 */
const getLogFilePath = (): string => {
  const dateStr = getDayTimeString(); // 只取日期部分 YYYY-MM-DD
  if (cachedLogFile?.day === dateStr) return cachedLogFile.path;

  const logsDir = getLogsDir();
  fs.mkdirSync(logsDir, { recursive: true });
  const filePath = path.join(logsDir, `${dateStr}.log`);
  cachedLogFile = { day: dateStr, path: filePath };
  return filePath;
};


/**
 * 获取调用者信息（文件名:行号）
 */
const getCallerInfo = (): string => {
  const stack = new Error().stack;
  if (!stack) return 'unknown:0';

  const lines = stack.split('\n');


  // 跳过当前函数、formatMessage、writeLog和具体日志函数的调用栈
  // 从调用栈看：0=Error, 1=getCallerInfo, 2=formatMessage, 3=writeLog, 4=logInfo/logWarn等, 5=实际调用者
  for (let i = 5; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (line) {
      // 主要格式: at ClassName.methodName (/path/file.js:line:column)
      let match = line.match(/at .+ \(([^\/\\]+)\.js:(\d+):\d+\)/);
      if (match) {
        // 将.js替换为.ts显示，并提取文件名
        const filename = `${match[1]}.ts`;
        return `${filename}:${match[2]}`;
      }

      // 备用格式: at functionName (/path/file.js:line:column)
      match = line.match(/at [^(]+ \(.*\/([^\/\\]+)\.js:(\d+):\d+\)/);
      if (match) {
        const filename = `${match[1]}.ts`;
        return `${filename}:${match[2]}`;
      }

      // 直接格式: at /path/file.js:line:column
      match = line.match(/at .*\/([^\/\\]+)\.js:(\d+):\d+/);
      if (match) {
        const filename = `${match[1]}.ts`;
        return `${filename}:${match[2]}`;
      }
    }
  }
  return 'unknown:0';
};

/**
 * 格式化日志消息
 */
const formatMessage = (level: LogLevel, message: string): string => {
  const timestamp = getTimeString(); // 使用时分秒格式
  const levelStr = level.toUpperCase();
  // 取调用栈较贵（new Error + 三次正则），只在 warn / error 下带上
  const callerInfo = LOG_LEVELS[level] >= LOG_LEVELS.warn ? ` [${getCallerInfo()}]` : '';
  return `[${timestamp}] [${levelStr}]${callerInfo}: ${message}`;
};

/**
 * 写入日志到文件和控制台
 */
const writeLog = (level: LogLevel, message: string, consoleMethod: (...args: any[]) => void): void => {
  if (!shouldLog(level)) {
    return;
  }

  const formattedMessage = formatMessage(level, message);

  // 输出到控制台
  consoleMethod(formattedMessage);

  // 写入文件
  try {
    const logFilePath = getLogFilePath();
    try {
      fs.appendFileSync(logFilePath, formattedMessage + '\n', 'utf8');
    } catch {
      // 日志目录被删时补建后重试一次
      fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
      fs.appendFileSync(logFilePath, formattedMessage + '\n', 'utf8');
    }

    // 定时清理日志文件（每小时最多执行一次）
    const nowTimestamp = nowMillis();
    if (nowTimestamp - lastCleanupTime > CLEANUP_INTERVAL) {
      lastCleanupTime = nowTimestamp;
      // 异步执行清理，避免阻塞日志写入
      setImmediate(() => {
        cleanupLogFiles();
      });
    }
  } catch (err) {
    // 避免递归调用logError，直接使用console.error
    if (level !== 'error') {
      console.error('日志写入失败:', err);
    }
  }
};

/**
 * 记录 debug 级别日志
 */
export const logDebug = (message: string): void => {
  writeLog('debug', message, console.log);
};

/**
 * 记录 info 级别日志
 */
export const logInfo = (message: string): void => {
  writeLog('info', message, console.log);
};

/**
 * 记录 warn 级别日志
 */
export const logWarn = (warning: string): void => {
  writeLog('warn', warning, console.warn);
};

/**
 * 记录 error 级别日志
 */
export const logError = (error: unknown): void => {
  if (error instanceof Error) {
    // 权限中断 或 用户中断信息 不记录
    if (error.message === 'Request cancelled by user' || error.message === 'Operation was interrupted by user') {
      return;
    }
  }
  
  let message: string;

  if (error instanceof Error) {
    message = `${error.message}\n${error.stack || ''}`;
  } else if (typeof error === 'string') {
    message = error;
  } else {
    message = JSON.stringify(error);
  }

  writeLog('error', message, console.error);
};

const DAILY_LOG_RE = /^\d{4}-\d{2}-\d{2}\.log$/;

/**
 * 清理普通日志文件，只保留最近指定数量的文件（按修改时间排序）
 * 仅清理按天命名的服务日志（YYYY-MM-DD.log），不影响同目录的 latest_llm.log 等固定文件
 */
const cleanupLogFiles = (): void => {
  try {
    const dir = getLogsDir();
    if (!fs.existsSync(dir)) {
      return;
    }

    const files = fs.readdirSync(dir)
      .filter(file => DAILY_LOG_RE.test(file))
      .map(file => ({
        name: file,
        path: path.join(dir, file),
        mtime: fs.statSync(path.join(dir, file)).mtime
      }))
      .sort((a, b) => b.mtime.getTime() - a.mtime.getTime());

    if (files.length > SERVICE_LOG_FILES_RETAIN_COUNT) {
      for (const file of files.slice(SERVICE_LOG_FILES_RETAIN_COUNT)) {
        try {
          fs.unlinkSync(file.path);
        } catch {
        }
      }
    }
  } catch {
  }
};
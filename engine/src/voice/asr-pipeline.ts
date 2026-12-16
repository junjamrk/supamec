import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

export type VoiceAsrEngineId = 'sherpa_onnx' | 'volcengine_seed_asr' | 'native_record_only';

export interface VoiceConfig {
  engine: VoiceAsrEngineId;
  sherpaModelDir?: string;
  volcAppId?: string;
  volcAccessToken?: string;
  volcResourceId?: string;
  autoUploadToFeishuMinutes: boolean;
}

export interface VoiceEngineStatus {
  nativeCaptureAvailable: boolean;
  nativeCaptureBinPath: string | null;
  activeEngine: VoiceAsrEngineId;
  sherpaReady: boolean;
  sherpaModelDir: string;
  volcConfigured: boolean;
  autoUploadToFeishuMinutes: boolean;
  feishuMinutesAvailable: boolean;
  hint: string;
}

export function loadVoiceConfig(stateDir: string): VoiceConfig {
  const cfgPath = join(stateDir, 'voice.json');
  const defaults: VoiceConfig = {
    engine: 'sherpa_onnx',
    sherpaModelDir: join(stateDir, 'models', 'sherpa-onnx-streaming-zipformer-bilingual-zh-en'),
    volcAppId: process.env.VOLC_ASR_APP_ID?.trim() || undefined,
    volcAccessToken: process.env.VOLC_ASR_ACCESS_TOKEN?.trim() || undefined,
    volcResourceId: process.env.VOLC_ASR_RESOURCE_ID?.trim() || 'volc.bigasr.sauc.duration',
    autoUploadToFeishuMinutes: true,
  };
  if (!existsSync(cfgPath)) {
    if (defaults.volcAppId && defaults.volcAccessToken) {
      defaults.engine = 'volcengine_seed_asr';
    }
    return defaults;
  }
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) as Partial<VoiceConfig>;
    return {
      ...defaults,
      ...parsed,
      volcAppId: parsed.volcAppId?.trim() || defaults.volcAppId,
      volcAccessToken: parsed.volcAccessToken?.trim() || defaults.volcAccessToken,
      volcResourceId: parsed.volcResourceId?.trim() || defaults.volcResourceId,
      autoUploadToFeishuMinutes: parsed.autoUploadToFeishuMinutes ?? true,
    };
  } catch {
    return defaults;
  }
}

export function saveVoiceConfig(stateDir: string, patch: Partial<VoiceConfig>): VoiceConfig {
  const next = { ...loadVoiceConfig(stateDir), ...patch };
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'voice.json'), JSON.stringify(next, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  return next;
}

export function resolveNativeSpyMacBin(repoRoot: string): string | null {
  const candidates = [
    process.env.SUPAMEC_MAC_BIN?.trim(),
    join(repoRoot, 'mac', 'dist', 'SpyMac.app', 'Contents', 'MacOS', 'SpyMac'),
    join(repoRoot, 'mac', '.build', 'release', 'SpyMac'),
    join(repoRoot, 'mac', '.build', 'debug', 'SpyMac'),
  ].filter((p): p is string => Boolean(p));
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

export function probeVoiceEngineStatus(stateDir: string, repoRoot: string): VoiceEngineStatus {
  const cfg = loadVoiceConfig(stateDir);
  const nativeBin = resolveNativeSpyMacBin(repoRoot);
  const sherpaModelDir =
    cfg.sherpaModelDir ?? join(stateDir, 'models', 'sherpa-onnx-streaming-zipformer-bilingual-zh-en');
  const sherpaPython = join(stateDir, 'voice-venv', 'bin', 'python');
  const sherpaReady =
    existsSync(sherpaPython) &&
    existsSync(sherpaModelDir) &&
    existsSync(join(sherpaModelDir, 'tokens.txt'));
  const volcConfigured = Boolean(cfg.volcAppId && cfg.volcAccessToken);

  let activeEngine: VoiceAsrEngineId = cfg.engine;
  if (activeEngine === 'volcengine_seed_asr' && !volcConfigured) {
    activeEngine = sherpaReady ? 'sherpa_onnx' : 'native_record_only';
  } else if (activeEngine === 'sherpa_onnx' && !sherpaReady) {
    activeEngine = volcConfigured ? 'volcengine_seed_asr' : 'native_record_only';
  }

  let hint = '';
  if (!nativeBin) {
    hint = '请先运行 mac/build-app.sh 编译原生 SpyMac 音频采集模块';
  } else if (activeEngine === 'volcengine_seed_asr') {
    hint = '原生双轨采集 + 官方火山引擎豆包 Seed-ASR 2.0 实时字幕已就绪，会后自动生成飞书妙记';
  } else if (activeEngine === 'sherpa_onnx') {
    hint = '原生双轨采集 + 本地免费 Sherpa-ONNX 中英流式字幕已就绪，会后自动生成飞书妙记';
  } else {
    hint =
      '原生双轨采集 + 会后飞书官方会议纪要已就绪（如需会中离线实时字幕，可配置本地 Sherpa-ONNX 模型或火山 Seed-ASR Key）';
  }

  return {
    nativeCaptureAvailable: Boolean(nativeBin),
    nativeCaptureBinPath: nativeBin,
    activeEngine,
    sherpaReady,
    sherpaModelDir,
    volcConfigured,
    autoUploadToFeishuMinutes: cfg.autoUploadToFeishuMinutes,
    feishuMinutesAvailable: true,
    hint,
  };
}

/**
 * Official Volcengine Doubao Seed-ASR 2.0 SAUC V3 WebSocket binary frame encoder/decoder
 * (`wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async`), per official Volcengine docs:
 * https://www.volcengine.com/docs/6561/1354869
 */
export function buildVolcSaucFullClientRequest(opts: {
  uid?: string;
  hotwords?: string[];
  enableSpeakerInfo?: boolean;
}): Buffer {
  const payload = {
    user: { uid: opts.uid || 'supamec-user' },
    audio: {
      format: 'pcm',
      rate: 16000,
      bits: 16,
      channel: 1,
    },
    request: {
      model_name: 'bigmodel',
      enable_itn: true,
      enable_punc: true,
      enable_ddc: true,
      show_utterances: true,
      ...(opts.enableSpeakerInfo ? { enable_speaker_info: true } : {}),
      ...(opts.hotwords && opts.hotwords.length > 0
        ? { corpus: { context: JSON.stringify({ hotwords: opts.hotwords.slice(0, 60).map((w) => ({ word: w })) }) } }
        : {}),
    },
  };
  const body = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
  const header = Buffer.from([0x11, 0x10, 0x11, 0x00]); // v1, 4-byte hdr, full-client, json+gzip
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, len, body]);
}

export function buildVolcSaucAudioChunkFrame(pcm16: Buffer, isLast = false): Buffer {
  const body = gzipSync(pcm16);
  const flags = isLast ? 0x22 : 0x20; // audio-only request, last-packet flag 0x02
  const header = Buffer.from([0x11, flags, 0x01, 0x00]); // raw + gzip
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, len, body]);
}

export function parseVolcSaucServerFrame(frame: Buffer): {
  text?: string;
  isFinal?: boolean;
  errorCode?: number;
  raw?: Record<string, unknown>;
} | null {
  if (frame.length < 8) return null;
  const headerWords = frame[0]! & 0x0f;
  const msgType = (frame[1]! >> 4) & 0x0f;
  const compression = frame[2]! & 0x0f;
  const headerLen = headerWords * 4;
  if (frame.length < headerLen + 4) return null;

  if (msgType === 0x0f) {
    const errorCode = frame.readUInt32BE(headerLen);
    return { errorCode };
  }
  if (msgType !== 0x09) return null; // server response

  // SAUC V3 server response has 4-byte sequence + 4-byte payload size
  const payloadOffset = headerLen + 8;
  if (frame.length < payloadOffset) return null;
  const payloadSize = frame.readUInt32BE(headerLen + 4);
  const payloadSlice = frame.subarray(payloadOffset, payloadOffset + payloadSize);
  try {
    const jsonBuf = compression === 1 ? gunzipSync(payloadSlice) : payloadSlice;
    const parsed = JSON.parse(jsonBuf.toString('utf8')) as Record<string, unknown>;
    const result = (parsed.result as Record<string, unknown> | undefined) ?? {};
    const text = typeof result.text === 'string' ? result.text.trim() : undefined;
    const utterances = Array.isArray(result.utterances)
      ? (result.utterances as Array<Record<string, unknown>>)
      : [];
    const isFinal = utterances.some((u) => u.definite === true);
    return { text, isFinal, raw: parsed };
  } catch {
    return null;
  }
}

export function buildVolcSaucHeaders(cfg: VoiceConfig): Record<string, string> {
  return {
    'X-Api-App-Key': cfg.volcAppId ?? '',
    'X-Api-Access-Key': cfg.volcAccessToken ?? '',
    'X-Api-Resource-Id': cfg.volcResourceId ?? 'volc.bigasr.sauc.duration',
    'X-Api-Connect-Id': randomUUID(),
  };
}

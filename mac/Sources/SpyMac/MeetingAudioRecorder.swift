import AVFoundation
import CoreAudio
import Foundation

/// Lightweight thread-safe 16 kHz / 16-bit / mono WAV file writer that updates its RIFF header
/// cleanly on finalize (even when interrupted by SIGTERM).
final class Pcm16WavWriter: @unchecked Sendable {
    let url: URL
    private let lock = NSLock()
    private var handle: FileHandle?
    private var dataBytes: UInt32 = 0
    private var closed = false
    private let sampleRate: UInt32 = 16_000
    private let channels: UInt16 = 1
    private let bitsPerSample: UInt16 = 16

    init(url: URL) throws {
        self.url = url
        let fm = FileManager.default
        try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        fm.createFile(atPath: url.path, contents: nil)
        let fh = try FileHandle(forWritingTo: url)
        self.handle = fh
        try fh.write(contentsOf: Self.makeHeader(dataBytes: 0, sampleRate: sampleRate, channels: channels, bitsPerSample: bitsPerSample))
    }

    func append(samples: [Int16]) {
        guard !samples.isEmpty else { return }
        lock.lock()
        defer { lock.unlock() }
        guard !closed, let fh = handle else { return }
        let byteCount = samples.count * MemoryLayout<Int16>.size
        samples.withUnsafeBytes { raw in
            let data = Data(bytes: raw.baseAddress!, count: byteCount)
            try? fh.write(contentsOf: data)
        }
        let next = UInt64(dataBytes) + UInt64(byteCount)
        dataBytes = next > UInt64(UInt32.max - 44) ? (UInt32.max - 44) : UInt32(next)
    }

    func finalize() {
        lock.lock()
        defer { lock.unlock() }
        guard !closed, let fh = handle else { return }
        closed = true
        do {
            try fh.seek(toOffset: 0)
            try fh.write(contentsOf: Self.makeHeader(dataBytes: dataBytes, sampleRate: sampleRate, channels: channels, bitsPerSample: bitsPerSample))
            try fh.synchronize()
            try fh.close()
        } catch {
            try? fh.close()
        }
        handle = nil
    }

    var totalBytesWritten: UInt32 {
        lock.lock()
        defer { lock.unlock() }
        return dataBytes
    }

    private static func makeHeader(dataBytes: UInt32, sampleRate: UInt32, channels: UInt16, bitsPerSample: UInt16) -> Data {
        var header = Data(capacity: 44)
        func appendLE<T: FixedWidthInteger>(_ v: T) {
            var le = v.littleEndian
            withUnsafeBytes(of: &le) { header.append(contentsOf: $0) }
        }
        let byteRate = sampleRate * UInt32(channels) * UInt32(bitsPerSample / 8)
        let blockAlign = channels * (bitsPerSample / 8)
        header.append(contentsOf: "RIFF".utf8)
        appendLE(UInt32(36 &+ dataBytes))
        header.append(contentsOf: "WAVE".utf8)
        header.append(contentsOf: "fmt ".utf8)
        appendLE(UInt32(16))
        appendLE(UInt16(1)) // PCM
        appendLE(channels)
        appendLE(sampleRate)
        appendLE(byteRate)
        appendLE(blockAlign)
        appendLE(bitsPerSample)
        header.append(contentsOf: "data".utf8)
        appendLE(dataBytes)
        return header
    }
}

/// Linear resampler + float32-to-int16 mono downmixer for Core Audio buffers.
private func resampleToMonoInt16(
    floats: UnsafePointer<Float>,
    frameCount: Int,
    channels: Int,
    interleaved: Bool,
    sourceSampleRate: Double,
    targetSampleRate: Double = 16_000.0
) -> [Int16] {
    guard frameCount > 0, channels > 0, sourceSampleRate > 0 else { return [] }
    let ratio = sourceSampleRate / targetSampleRate
    let outCount = max(1, Int(Double(frameCount) / ratio))
    var out = [Int16](repeating: 0, count: outCount)
    for i in 0..<outCount {
        let srcPos = Double(i) * ratio
        let idx = min(frameCount - 1, Int(srcPos))
        var sum: Float = 0
        if interleaved {
            let base = idx * channels
            for ch in 0..<channels {
                sum += floats[base + ch]
            }
        } else {
            sum = floats[idx]
        }
        let mono = max(-1.0, min(1.0, sum / Float(channels)))
        out[i] = Int16(mono * 32767.0)
    }
    return out
}

private func computeRms(_ samples: [Int16]) -> Double {
    guard !samples.isEmpty else { return 0.0 }
    var sumSq: Double = 0
    for s in samples {
        let n = Double(s) / 32768.0
        sumSq += n * n
    }
    return sqrt(sumSq / Double(samples.count))
}

/// Native macOS 14.2+ / macOS 26 Core Audio Process Tap + AVAudioEngine Dual-Track Meeting Recorder.
/// Eliminates Python `spy-ear` dependencies and ScreenCaptureKit monthly purple-dot prompts!
final class NativeMeetingAudioRecorder: @unchecked Sendable {
    private let meetingId: String
    private let outDir: URL
    private let meWriter: Pcm16WavWriter?
    private let themWriter: Pcm16WavWriter?
    private let mixedWriter: Pcm16WavWriter?

    private var micEngine: AVAudioEngine?
    private var tapId: AudioObjectID = kAudioObjectUnknown
    private var aggregateDeviceId: AudioObjectID = kAudioObjectUnknown
    private var ioProcId: AudioDeviceIOProcID?

    private let stateLock = NSLock()
    private var micRunning = false
    private var tapRunning = false
    private var latestRmsMe: Double = 0.0
    private var latestRmsThem: Double = 0.0
    private var nonZeroTapFrames: Int = 0
    private var totalTapFrames: Int = 0
    private var recentMeSamples: [Int16] = []
    private var recentThemSamples: [Int16] = []
    private var tapError: String?
    private var micError: String?

    init(meetingId: String, outDir: URL) {
        self.meetingId = meetingId
        self.outDir = outDir
        self.meWriter = try? Pcm16WavWriter(url: outDir.appendingPathComponent("audio_me.wav"))
        self.themWriter = try? Pcm16WavWriter(url: outDir.appendingPathComponent("audio_them.wav"))
        self.mixedWriter = try? Pcm16WavWriter(url: outDir.appendingPathComponent("meeting_recording.wav"))
    }

    func start() -> (micOk: Bool, tapOk: Bool, detail: String) {
        startMicrophoneCapture()
        startSystemAudioProcessTap()

        stateLock.lock()
        let mOk = micRunning
        let tOk = tapRunning
        let mErr = micError
        let tErr = tapError
        stateLock.unlock()

        var parts: [String] = []
        parts.append(mOk ? "麦克风已就绪" : "麦克风不可用(\(mErr ?? "无权限"))")
        parts.append(tOk ? "系统音频 Process Tap 已就绪" : "系统音频暂未启用(\(tErr ?? "需要系统音频录制权限"))")
        return (mOk, tOk, parts.joined(separator: "；"))
    }

    private func startMicrophoneCapture() {
        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let hwFormat = inputNode.outputFormat(forBus: 0)
        guard hwFormat.sampleRate > 0, hwFormat.channelCount > 0 else {
            stateLock.lock()
            micError = "未检测到可用麦克风输入设备"
            stateLock.unlock()
            return
        }

        inputNode.installTap(onBus: 0, bufferSize: 2048, format: hwFormat) { [weak self] buffer, _ in
            guard let self, let channelData = buffer.floatChannelData else { return }
            let frameCount = Int(buffer.frameLength)
            guard frameCount > 0 else { return }
            let samples = resampleToMonoInt16(
                floats: channelData[0],
                frameCount: frameCount,
                channels: 1,
                interleaved: false,
                sourceSampleRate: hwFormat.sampleRate
            )
            self.handleMeSamples(samples)
        }

        do {
            try engine.start()
            self.micEngine = engine
            stateLock.lock()
            micRunning = true
            stateLock.unlock()
        } catch {
            inputNode.removeTap(onBus: 0)
            stateLock.lock()
            micError = error.localizedDescription
            stateLock.unlock()
        }
    }

    private func startSystemAudioProcessTap() {
        guard #available(macOS 14.2, *) else {
            stateLock.lock()
            tapError = "需要 macOS 14.2+"
            stateLock.unlock()
            return
        }

        // Exclude SpyMac's own process object ID if resolvable
        var excludeList: [AudioObjectID] = []
        var selfPid = ProcessInfo.processInfo.processIdentifier
        var pidAddr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var selfProcObj: AudioObjectID = kAudioObjectUnknown
        var propSize = UInt32(MemoryLayout<AudioObjectID>.size)
        let pidStatus = AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject),
            &pidAddr,
            UInt32(MemoryLayout<pid_t>.size),
            &selfPid,
            &propSize,
            &selfProcObj
        )
        if pidStatus == noErr, selfProcObj != kAudioObjectUnknown {
            excludeList.append(selfProcObj)
        }

        let tapDesc = CATapDescription(stereoGlobalTapButExcludeProcesses: excludeList)
        tapDesc.name = "AIU-SPY Meeting System Audio Tap"
        tapDesc.isPrivate = true
        tapDesc.muteBehavior = .unmuted

        var createdTapId: AudioObjectID = kAudioObjectUnknown
        let tapStatus = AudioHardwareCreateProcessTap(tapDesc, &createdTapId)
        guard tapStatus == noErr, createdTapId != kAudioObjectUnknown else {
            stateLock.lock()
            tapError = "Process Tap 创建失败 (OSStatus=\(tapStatus))，请在系统设置→隐私与安全性→系统音频录制中允许 AIU-SPY"
            stateLock.unlock()
            return
        }
        self.tapId = createdTapId

        // Read tap UID and format
        var tapUidRef: Unmanaged<CFString>?
        var uidSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        var uidAddr = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyUID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let uidStatus = AudioObjectGetPropertyData(createdTapId, &uidAddr, 0, nil, &uidSize, &tapUidRef)
        guard uidStatus == noErr, let tapUid = tapUidRef?.takeRetainedValue() as String? else {
            AudioHardwareDestroyProcessTap(createdTapId)
            self.tapId = kAudioObjectUnknown
            stateLock.lock()
            tapError = "读取 Process Tap UID 失败"
            stateLock.unlock()
            return
        }

        var tapFormat = AudioStreamBasicDescription()
        var fmtSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        var fmtAddr = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyFormat,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        _ = AudioObjectGetPropertyData(createdTapId, &fmtAddr, 0, nil, &fmtSize, &tapFormat)
        let tapSampleRate = tapFormat.mSampleRate > 0 ? tapFormat.mSampleRate : 48_000.0
        let tapChannels = max(1, Int(tapFormat.mChannelsPerFrame))

        // Create private aggregate device containing the process tap
        let aggUid = "com.aiu-spy.tap.agg.\(UUID().uuidString)"
        let aggDict: [String: Any] = [
            kAudioAggregateDeviceNameKey as String: "AIU-SPY Tap Aggregate",
            kAudioAggregateDeviceUIDKey as String: aggUid,
            kAudioAggregateDeviceIsPrivateKey as String: true,
            kAudioAggregateDeviceIsStackedKey as String: false,
            kAudioAggregateDeviceTapAutoStartKey as String: true,
            kAudioAggregateDeviceTapListKey as String: [
                [
                    kAudioSubTapUIDKey as String: tapUid,
                    kAudioSubTapDriftCompensationKey as String: true,
                ]
            ],
        ]

        var aggId: AudioObjectID = kAudioObjectUnknown
        let aggStatus = AudioHardwareCreateAggregateDevice(aggDict as CFDictionary, &aggId)
        guard aggStatus == noErr, aggId != kAudioObjectUnknown else {
            AudioHardwareDestroyProcessTap(createdTapId)
            self.tapId = kAudioObjectUnknown
            stateLock.lock()
            tapError = "创建音频聚合设备失败 (OSStatus=\(aggStatus))"
            stateLock.unlock()
            return
        }
        self.aggregateDeviceId = aggId

        let ioQueue = DispatchQueue(label: "com.aiu-spy.tap.io", qos: .userInitiated)
        var procId: AudioDeviceIOProcID?
        let createStatus = AudioDeviceCreateIOProcIDWithBlock(&procId, aggId, ioQueue) { [weak self] _, inInputData, _, _, _ in
            guard let self else { return }
            let bufList = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData))
            for audioBuf in bufList {
                guard let mData = audioBuf.mData, audioBuf.mDataByteSize > 0 else { continue }
                let channels = max(1, Int(audioBuf.mNumberChannels))
                let floatCount = Int(audioBuf.mDataByteSize) / MemoryLayout<Float>.size
                let frameCount = floatCount / channels
                if frameCount <= 0 { continue }
                let floatPtr = mData.assumingMemoryBound(to: Float.self)
                let samples = resampleToMonoInt16(
                    floats: floatPtr,
                    frameCount: frameCount,
                    channels: channels,
                    interleaved: channels > 1,
                    sourceSampleRate: tapSampleRate
                )
                self.handleThemSamples(samples)
                break
            }
        }

        guard createStatus == noErr, let validProcId = procId else {
            AudioHardwareDestroyAggregateDevice(aggId)
            AudioHardwareDestroyProcessTap(createdTapId)
            self.aggregateDeviceId = kAudioObjectUnknown
            self.tapId = kAudioObjectUnknown
            stateLock.lock()
            tapError = "创建系统音频回调失败 (OSStatus=\(createStatus))"
            stateLock.unlock()
            return
        }
        self.ioProcId = validProcId

        let startStatus = AudioDeviceStart(aggId, validProcId)
        guard startStatus == noErr else {
            AudioDeviceDestroyIOProcID(aggId, validProcId)
            AudioHardwareDestroyAggregateDevice(aggId)
            AudioHardwareDestroyProcessTap(createdTapId)
            self.ioProcId = nil
            self.aggregateDeviceId = kAudioObjectUnknown
            self.tapId = kAudioObjectUnknown
            stateLock.lock()
            tapError = "启动系统音频 Tap 失败 (OSStatus=\(startStatus)，channels=\(tapChannels))"
            stateLock.unlock()
            return
        }

        stateLock.lock()
        tapRunning = true
        stateLock.unlock()
    }

    private func handleMeSamples(_ samples: [Int16]) {
        meWriter?.append(samples: samples)
        let rms = computeRms(samples)
        stateLock.lock()
        latestRmsMe = rms
        recentMeSamples.append(contentsOf: samples)
        let mixed = drainMixedLocked()
        stateLock.unlock()
        if !mixed.isEmpty {
            mixedWriter?.append(samples: mixed)
        }
    }

    private func handleThemSamples(_ samples: [Int16]) {
        themWriter?.append(samples: samples)
        let rms = computeRms(samples)
        stateLock.lock()
        latestRmsThem = rms
        totalTapFrames += samples.count
        if rms > 0.0005 {
            nonZeroTapFrames += samples.count
        }
        recentThemSamples.append(contentsOf: samples)
        let mixed = drainMixedLocked()
        stateLock.unlock()
        if !mixed.isEmpty {
            mixedWriter?.append(samples: mixed)
        }
    }

    private func drainMixedLocked() -> [Int16] {
        // Mix available chunks when both tracks running, or flush single active track directly
        if micRunning && tapRunning {
            let n = min(recentMeSamples.count, recentThemSamples.count)
            if n >= 1600 {
                var out = [Int16](repeating: 0, count: n)
                for i in 0..<n {
                    let sum = Int32(recentMeSamples[i]) + Int32(recentThemSamples[i])
                    out[i] = Int16(max(-32768, min(32767, sum)))
                }
                recentMeSamples.removeFirst(n)
                recentThemSamples.removeFirst(n)
                return out
            }
            // Prevent unbounded drift if one track stalls
            if recentMeSamples.count > 16_000 {
                let flushed = recentMeSamples
                recentMeSamples.removeAll(keepingCapacity: true)
                return flushed
            }
            if recentThemSamples.count > 16_000 {
                let flushed = recentThemSamples
                recentThemSamples.removeAll(keepingCapacity: true)
                return flushed
            }
            return []
        } else if micRunning && recentMeSamples.count >= 1600 {
            let flushed = recentMeSamples
            recentMeSamples.removeAll(keepingCapacity: true)
            return flushed
        } else if tapRunning && recentThemSamples.count >= 1600 {
            let flushed = recentThemSamples
            recentThemSamples.removeAll(keepingCapacity: true)
            return flushed
        }
        return []
    }

    func statusJsonLine() -> String {
        stateLock.lock()
        let mOk = micRunning
        let tOk = tapRunning
        let rMe = latestRmsMe
        let rThem = latestRmsThem
        let permSilent = tOk && totalTapFrames > 16_000 * 8 && nonZeroTapFrames == 0
        let tErr = tapError
        let mErr = micError
        stateLock.unlock()

        var obj: [String: Any] = [
            "type": "status",
            "meeting_id": meetingId,
            "ok": mOk || tOk,
            "mic_ok": mOk,
            "tap_ok": tOk,
            "rms_me": round(rMe * 10_000) / 10_000,
            "rms_them": round(rThem * 10_000) / 10_000,
            "permission_silent": permSilent,
            "recording_path": outDir.appendingPathComponent("meeting_recording.wav").path,
            "bytes_recorded": Int(mixedWriter?.totalBytesWritten ?? 0),
        ]
        if let tErr { obj["tap_error"] = tErr }
        if let mErr { obj["mic_error"] = mErr }
        if let data = try? JSONSerialization.data(withJSONObject: obj),
           let str = String(data: data, encoding: .utf8) {
            return str
        }
        return "{\"type\":\"status\",\"ok\":true}"
    }

    func stop() {
        if let engine = micEngine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
            micEngine = nil
        }
        if let procId = ioProcId, aggregateDeviceId != kAudioObjectUnknown {
            _ = AudioDeviceStop(aggregateDeviceId, procId)
            _ = AudioDeviceDestroyIOProcID(aggregateDeviceId, procId)
            ioProcId = nil
        }
        if aggregateDeviceId != kAudioObjectUnknown {
            _ = AudioHardwareDestroyAggregateDevice(aggregateDeviceId)
            aggregateDeviceId = kAudioObjectUnknown
        }
        if #available(macOS 14.2, *), tapId != kAudioObjectUnknown {
            _ = AudioHardwareDestroyProcessTap(tapId)
            tapId = kAudioObjectUnknown
        }

        stateLock.lock()
        let tail = recentMeSamples.count >= recentThemSamples.count ? recentMeSamples : recentThemSamples
        recentMeSamples.removeAll()
        recentThemSamples.removeAll()
        micRunning = false
        tapRunning = false
        stateLock.unlock()
        if !tail.isEmpty {
            mixedWriter?.append(samples: tail)
        }
        meWriter?.finalize()
        themWriter?.finalize()
        mixedWriter?.finalize()
    }
}

/// Headless CLI entrypoint invoked by the Node engine:
/// `SpyMac --capture-audio --meeting-id <id> --out-dir <dir>`
enum NativeAudioCaptureCLI {
    static func run(arguments: [String]) -> Int32 {
        var meetingId = "meeting_\(Int(Date().timeIntervalSince1970))"
        var outDirPath = NSTemporaryDirectory()

        var idx = 0
        while idx < arguments.count {
            let arg = arguments[idx]
            if arg == "--meeting-id", idx + 1 < arguments.count {
                meetingId = arguments[idx + 1]
                idx += 2
                continue
            }
            if arg == "--out-dir", idx + 1 < arguments.count {
                outDirPath = arguments[idx + 1]
                idx += 2
                continue
            }
            idx += 1
        }

        let outDir = URL(fileURLWithPath: outDirPath, isDirectory: true)
        let recorder = NativeMeetingAudioRecorder(meetingId: meetingId, outDir: outDir)
        let started = recorder.start()

        let readyPayload: [String: Any] = [
            "type": "ready",
            "meeting_id": meetingId,
            "ok": started.micOk || started.tapOk,
            "mic_ok": started.micOk,
            "tap_ok": started.tapOk,
            "detail": started.detail,
            "recording_path": outDir.appendingPathComponent("meeting_recording.wav").path,
        ]
        if let data = try? JSONSerialization.data(withJSONObject: readyPayload),
           let line = String(data: data, encoding: .utf8) {
            print(line)
            fflush(stdout)
        }

        guard started.micOk || started.tapOk else {
            fputs("[SpyMac-Audio] Capture failed: \(started.detail)\n", stderr)
            fflush(stderr)
            recorder.stop()
            return 3
        }

        // Handle SIGTERM / SIGINT cleanly so WAV headers always finalize!
        signal(SIGTERM, SIG_IGN)
        signal(SIGINT, SIG_IGN)
        let stopSem = DispatchSemaphore(value: 0)
        let sigQueue = DispatchQueue(label: "com.aiu-spy.audio.signals")
        let termSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: sigQueue)
        let intSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: sigQueue)
        termSrc.setEventHandler { stopSem.signal() }
        intSrc.setEventHandler { stopSem.signal() }
        termSrc.resume()
        intSrc.resume()

        // Emit periodic JSON heartbeat until stopped
        let timer = DispatchSource.makeTimerSource(queue: sigQueue)
        timer.schedule(deadline: .now() + 2.0, repeating: 2.0)
        timer.setEventHandler {
            print(recorder.statusJsonLine())
            fflush(stdout)
        }
        timer.resume()

        stopSem.wait()
        timer.cancel()
        termSrc.cancel()
        intSrc.cancel()
        recorder.stop()

        let finalPayload: [String: Any] = [
            "type": "stopped",
            "meeting_id": meetingId,
            "recording_path": outDir.appendingPathComponent("meeting_recording.wav").path,
        ]
        if let data = try? JSONSerialization.data(withJSONObject: finalPayload),
           let line = String(data: data, encoding: .utf8) {
            print(line)
            fflush(stdout)
        }
        return 0
    }
}

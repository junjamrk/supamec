import AVFoundation
import SupaMecClient
import Speech
import SwiftUI

@MainActor
final class ComposerDictation: ObservableObject {
  enum Phase { case idle, requesting, listening, finishing }
  @Published private(set) var phase: Phase = .idle
  @Published private(set) var transcript = ""
  private var generation = UUID()
  private var engine: AVAudioEngine?
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var recognizer: SFSpeechRecognizer?
  private var task: SFSpeechRecognitionTask?
  private var timeout: Task<Void, Never>?
  private var commit: ((String) -> Void)?
  private var failure: ((String, String) -> Void)?
  private var tapInstalled = false
  private let speechPermission: () async -> SFSpeechRecognizerAuthorizationStatus
  private let microphonePermission: () async -> Bool
  private let processTapHook: ProcessTapCaptureHook?
  var processTapAvailability: ProcessTapAvailability {
    processTapHook?.checkAvailability() ?? .unavailable(reason: "Process tap hook disabled")
  }

  init(
    speechPermission: @escaping () async -> SFSpeechRecognizerAuthorizationStatus = {
      await withCheckedContinuation { continuation in
        SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
      }
    },
    microphonePermission: @escaping () async -> Bool = {
      await AVCaptureDevice.requestAccess(for: .audio)
    },
    processTapHook: ProcessTapCaptureHook? = CoreAudioProcessTapHook()
  ) {
    self.speechPermission = speechPermission
    self.microphonePermission = microphonePermission
    self.processTapHook = processTapHook
  }

  private nonisolated static func inputTap(_ request: SFSpeechAudioBufferRecognitionRequest)
    -> AVAudioNodeTapBlock
  {
    { buffer, _ in request.append(buffer) }
  }

  func start(
    locale: Locale, commit: @escaping (String) -> Void, failure: @escaping (String, String) -> Void
  ) async {
    guard phase == .idle else { return }
    let ticket = UUID()
    generation = ticket
    self.commit = commit
    self.failure = failure
    transcript = ""
    phase = .requesting
    let speech = await speechPermission()
    guard ticket == generation else { return }
    guard speech == .authorized else {
      fail(
        "未获语音识别权限，可在系统设置中开启。",
        "Speech recognition permission is required. You can enable it in System Settings.")
      return
    }
    let mic = await microphonePermission()
    guard ticket == generation else { return }
    guard mic else {
      fail(
        "未获麦克风权限，可在系统设置中开启。", "Microphone access is required. You can enable it in System Settings."
      )
      return
    }
    guard let recognizer = SFSpeechRecognizer(locale: locale), recognizer.isAvailable else {
      fail("当前语言的听写服务不可用。", "Dictation is unavailable for this language.")
      return
    }
    self.recognizer = recognizer
    let engine = AVAudioEngine()
    self.engine = engine
    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.channelCount > 0, format.sampleRate > 0 else {
      fail("未找到可用的麦克风。", "No microphone is available.")
      return
    }
    let request = SFSpeechAudioBufferRecognitionRequest()
    self.request = request
    request.shouldReportPartialResults = true
    if recognizer.supportsOnDeviceRecognition { request.requiresOnDeviceRecognition = true }
    input.installTap(onBus: 0, bufferSize: 1024, format: format, block: Self.inputTap(request))
    tapInstalled = true
    task = recognizer.recognitionTask(with: request) { [weak self] result, error in
      let text = result?.bestTranscription.formattedString
      let final = result?.isFinal == true
      let failed = error != nil
      Task { @MainActor in
        guard let self, self.generation == ticket else { return }
        if let text, !text.isEmpty { self.transcript = text }
        if final || (failed && self.phase == .finishing) {
          self.finish()
        } else if failed {
          self.fail("听写中断，请重试。", "Dictation stopped unexpectedly. Try again.")
        }
      }
    }
    do {
      engine.prepare()
      try engine.start()
      phase = .listening
    } catch { fail("麦克风启动失败，请检查输入设备。", "The microphone could not start. Check your audio input.") }
  }
  func stop() {
    guard phase == .listening else { return }
    let ticket = generation
    phase = .finishing
    stopInput()
    request?.endAudio()
    timeout = Task {
      try? await Task.sleep(nanoseconds: 2_000_000_000)
      guard !Task.isCancelled, generation == ticket else { return }
      finish()
    }
  }
  func cancel() { reset() }
  private func finish() {
    let text = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
    let callback = commit
    let err = failure
    reset()
    if text.isEmpty { err?("没有识别到语音。", "No speech was recognized.") } else { callback?(text) }
  }
  private func fail(_ zh: String, _ en: String) {
    let callback = failure
    reset()
    callback?(zh, en)
  }
  private func stopInput() {
    if engine?.isRunning == true { engine?.stop() }
    if tapInstalled {
      engine?.inputNode.removeTap(onBus: 0)
      tapInstalled = false
    }
    if let processTapHook {
      Task { await processTapHook.stopCapture() }
    }
  }
  private func reset() {
    generation = UUID()
    timeout?.cancel()
    timeout = nil
    stopInput()
    request?.endAudio()
    task?.cancel()
    task = nil
    request = nil
    engine = nil
    recognizer = nil
    commit = nil
    failure = nil
    transcript = ""
    phase = .idle
  }
}

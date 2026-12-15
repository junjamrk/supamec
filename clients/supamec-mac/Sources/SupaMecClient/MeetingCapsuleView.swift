import SwiftUI

// MARK: - Meeting Autopilot Prompt Capsule & Observe-Only / Gate-Protected Live Switch

public struct MeetingAutopilotDockCapsule: View {
  @ObservedObject var voice: PresenceAndVoiceStore

  public init(voice: PresenceAndVoiceStore) {
    self.voice = voice
  }

  public init(store: SuperAgentStore) {
    self.voice = store.voice
  }

  public var body: some View {
    VStack(spacing: 6) {
      if voice.meetingDetected && !voice.meetingPromptDismissed && !voice.dualTrackAutopilotActive {
        VStack(alignment: .leading, spacing: 6) {
          HStack(spacing: 6) {
            Image(systemName: "waveform.and.mic")
              .font(.system(size: 11.5, weight: .semibold))
              .foregroundStyle(Theme.agent)
            Text(verbatim: "会议中 · \(voice.meetingPromptApp ?? "会议")")
              .font(Theme.font(11.5, .semibold))
              .foregroundStyle(Theme.ink)
              .lineLimit(1)
              .truncationMode(.tail)
            Spacer(minLength: 4)
            Button {
              voice.dismissMeetingPrompt()
            } label: {
              Image(systemName: "xmark")
                .font(.system(size: 9, weight: .bold))
                .foregroundStyle(Theme.muted)
                .frame(width: 18, height: 18)
                .background(Color(rgb: 0xf2f2f5), in: Circle())
            }
            .accessibilityLabel("忽略会议录制提示")
          }
          Text("双轨采集 self + remote 流式纪要")
            .font(Theme.font(10))
            .foregroundStyle(Theme.muted)
            .lineLimit(1)
          HStack(spacing: 6) {
            modeToggleButton
            Spacer(minLength: 4)
            Button(
              (voice.voiceCaptureConsentPolicy.canCaptureMic && voice.voiceCaptureConsentPolicy.canCaptureSystemAudio)
                ? "开启录制"
                : "授权并开启录制"
            ) {
              Task {
                voice.grantMeetingCaptureConsent(mic: true, systemAudio: true)
                _ = await voice.startMeetingAutopilot()
              }
            }
            .font(Theme.font(10.5, .semibold))
            .foregroundStyle(.white)
            .padding(.horizontal, 10)
            .frame(height: 22)
            .background(Theme.ink, in: Capsule())
          }
        }
        .padding(9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.white.opacity(0.97), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Theme.agent.opacity(0.32), lineWidth: 1))
        .shadow(color: .black.opacity(0.08), radius: 8, y: 3)
      } else if voice.dualTrackAutopilotActive {
        VStack(alignment: .leading, spacing: 6) {
          HStack(spacing: 6) {
            Circle()
              .fill(Color(rgb: 0xc0352b))
              .frame(width: 7, height: 7)
            Text(verbatim: "双轨录制中 · \(voice.meetingSegmentsBuffer.count)段/\(voice.voiceCapturedChunkCount)块")
              .font(Theme.font(11, .semibold))
              .foregroundStyle(Theme.ink)
              .lineLimit(1)
              .truncationMode(.tail)
            Spacer(minLength: 4)
          }
          HStack(spacing: 6) {
            modeToggleButton
            Spacer(minLength: 4)
            Button("结束并归档") {
              Task { _ = await voice.stopMeetingAutopilot() }
            }
            .font(Theme.font(10.5, .semibold))
            .foregroundStyle(.white)
            .padding(.horizontal, 9)
            .frame(height: 22)
            .background(Color(rgb: 0xc0352b), in: Capsule())
          }
        }
        .padding(9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.white.opacity(0.97), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Color(rgb: 0xc0352b).opacity(0.35), lineWidth: 1))
        .shadow(color: .black.opacity(0.08), radius: 8, y: 3)
      }
    }
    .buttonStyle(.plain)
  }

  private var modeToggleButton: some View {
    Button {
      voice.setAutopilotObserveOnly(!voice.autopilotObserveOnly)
    } label: {
      HStack(spacing: 4) {
        Circle()
          .fill(voice.autopilotObserveOnly ? Theme.muted : Theme.green)
          .frame(width: 5, height: 5)
        Text(verbatim: voice.autopilotObserveOnly ? "Observe-Only" : "Gate-Protected")
          .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
          .foregroundStyle(voice.autopilotObserveOnly ? Theme.muted : Theme.green)
          .lineLimit(1)
      }
      .padding(.horizontal, 7)
      .frame(height: 20)
      .background(voice.autopilotObserveOnly ? Color(rgb: 0xf2f2f5) : Color(rgb: 0xe8f3ec), in: Capsule())
    }
    .help("切换 Observe-Only 与 Gate-Protected Live 模式")
  }
}

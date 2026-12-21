import AVFoundation
import Observation
import OSLog
import SwiftUI

/// One video to show for a track: a file or an HLS stream, or a music video on YouTube, whose
/// stream yt-dlp finds; AVPlayer plays them all.
enum Visual: Equatable {
    case file(URL, musicVideo: Bool)
    case youtube(String)

    var key: String {
        switch self {
        case .file(let url, _): url.absoluteString
        case .youtube(let id): "youtube:\(id)"
        }
    }
}

enum VideoPlace: Equatable {
    case background, tile
}

/// The video to show, in order of preference: a music video (the iTunes Store's preview, then
/// the one on YouTube), the track's own video shot, the artist's video, the album's motion cover.
/// None when that one was disliked: the track then shows its cover.
func pickVisual(_ visuals: TrackVisuals?) -> Visual? {
    guard let visual = preferredVisual(visuals), !DislikedVideos.contains(visual) else { return nil }
    return visual
}

private func preferredVisual(_ visuals: TrackVisuals?) -> Visual? {
    guard let visuals else { return nil }
    if let link = visuals.musicVideo, let url = URL(string: link) { return .file(url, musicVideo: true) }
    if let id = visuals.youtubeId, YouTubeStreams.available { return .youtube(id) }
    for link in [visuals.video, visuals.artistVideo, visuals.motionCover] {
        if let link, let url = URL(string: link) { return .file(url, musicVideo: false) }
    }
    return nil
}

/// Videos the user disliked, by their keys; they are never shown again.
enum DislikedVideos {
    private static let defaultsKey = "dislikedVideos"

    static func contains(_ visual: Visual) -> Bool {
        UserDefaults.standard.stringArray(forKey: defaultsKey)?.contains(visual.key) == true
    }

    static func add(_ visual: Visual) {
        var keys = UserDefaults.standard.stringArray(forKey: defaultsKey) ?? []
        guard !keys.contains(visual.key) else { return }
        keys.append(visual.key)
        UserDefaults.standard.set(keys, forKey: defaultsKey)
    }
}

/// The video streams of YouTube videos, as yt-dlp finds them: H.264 (or HEVC) without sound, no
/// larger than 720p, enough for a background, which AVPlayer plays as a plain file. A web view
/// would play them too, but its processes would cost more memory than the whole app. Google's
/// links last some hours; a found one is kept for one.
enum YouTubeStreams {
    private static let keep: TimeInterval = 3600
    @MainActor private static var found: [String: (url: URL, at: Date)] = [:]
    private static let format =
        "bv*[vcodec^=avc1][height<=720]/bv*[vcodec^=hvc1][height<=720]/bv*[protocol=m3u8_native][height<=720]"

    /// yt-dlp, where Homebrew, pip or the user put it.
    static let tool: URL? = {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let paths =
            ["/opt/homebrew/bin/yt-dlp", "/usr/local/bin/yt-dlp", "\(home)/.local/bin/yt-dlp"]
            + (ProcessInfo.processInfo.environment["PATH"] ?? "").split(separator: ":").map { "\($0)/yt-dlp" }
        return paths.first { FileManager.default.isExecutableFile(atPath: $0) }.map { URL(fileURLWithPath: $0) }
    }()

    static var available: Bool { tool != nil }

    /// How long yt-dlp may take before it is stopped.
    private static let timeout: TimeInterval = 60
    private static let log = Logger(subsystem: "net.entro.yandex-music-remote", category: "video")

    @MainActor static func stream(_ id: String) async -> URL? {
        if let known = found[id], Date().timeIntervalSince(known.at) < keep { return known.url }
        guard let tool else { return nil }
        let started = Date()
        let result = await Task.detached { run(tool, id) }.value
        let took = String(format: "%.1f s", Date().timeIntervalSince(started))
        switch result {
        case .success(let url):
            log.info("yt-dlp found the stream of \(id, privacy: .public) in \(took, privacy: .public)")
            found[id] = (url, Date())
            return url
        case .failure(let error):
            log.error("yt-dlp failed on \(id, privacy: .public) after \(took, privacy: .public): \(error.text, privacy: .public)")
            return nil
        }
    }

    struct Failure: Error {
        let text: String
    }

    private static func run(_ tool: URL, _ id: String) -> Result<URL, Failure> {
        let ytDlp = Process()
        ytDlp.executableURL = tool
        ytDlp.arguments = [
            "-q", "--no-warnings", "--no-playlist", "-f", format, "--get-url", "https://www.youtube.com/watch?v=\(id)",
        ]
        let output = Pipe()
        let errors = Pipe()
        ytDlp.standardOutput = output
        ytDlp.standardError = errors
        do { try ytDlp.run() } catch { return .failure(Failure(text: error.localizedDescription)) }
        let stop = DispatchWorkItem { if ytDlp.isRunning { ytDlp.terminate() } }
        DispatchQueue.global().asyncAfter(deadline: .now() + timeout, execute: stop)
        let data = output.fileHandleForReading.readDataToEndOfFile()
        let errorText = String(decoding: errors.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        ytDlp.waitUntilExit()
        stop.cancel()
        if ytDlp.terminationReason == .uncaughtSignal {
            return .failure(Failure(text: "stopped after \(Int(timeout)) s"))
        }
        let lastError = errorText.split(separator: "\n").last.map(String.init) ?? "exit \(ytDlp.terminationStatus)"
        guard ytDlp.terminationStatus == 0,
            let url = String(decoding: data, as: UTF8.self).split(separator: "\n").first.flatMap({ URL(string: String($0)) })
        else { return .failure(Failure(text: lastError)) }
        return .success(url)
    }
}

/// Plays one video at a time, without sound, wherever it fits: a wide one fills the background,
/// a tall or square one takes the cover's tile. The video plays only while the music does and the
/// window is visible.
@MainActor
@Observable
final class VideoStage {
    private(set) var player: AVPlayer?
    private(set) var place: VideoPlace?
    /// The video has started playing; it fades in then.
    private(set) var shown = false
    /// The video's picture size, once it is known.
    private(set) var size: CGSize = .zero
    /// The video shown now, or being loaded.
    private(set) var visual: Visual?
    var onPlace: (VideoPlace?) -> Void = { _ in }

    /// The video's page on YouTube, when it comes from there.
    var youtubePage: URL? {
        guard case .youtube(let id) = visual else { return nil }
        return URL(string: "https://www.youtube.com/watch?v=\(id)")
    }

    /// A video on YouTube drifts this far from the track before it is put back in step.
    private static let youtubeDrift: Double = 3

    private var key = ""
    /// The video is the track's music video from YouTube, which keeps to the track's position.
    private var inStep = false
    private var playing = false
    var visible = true {
        didSet { apply() }
    }
    /// Where the track is now, for a YouTube video to follow.
    var position: () -> Double = { 0 }
    private var observers: [NSKeyValueObservation] = []
    private var endObserver: NSObjectProtocol?

    private var active: Bool { playing && visible }

    /// The track's music video is ready to fill the screen, whether or not the music is paused.
    var hasMusicVideo: Bool {
        guard place == .background else { return false }
        switch visual {
        case .youtube, .file(_, musicVideo: true): return true
        default: return false
        }
    }

    /// Puts the video shown now on the disliked list and takes it away; the track keeps its cover.
    func dislike() {
        guard let visual else { return }
        DislikedVideos.add(visual)
        show(nil)
    }

    func show(_ visual: Visual?) {
        guard (visual?.key ?? "") != key else { return }
        key = visual?.key ?? ""
        self.visual = visual
        clear()
        switch visual {
        case .file(let url, let musicVideo):
            load(url, background: musicVideo)
        case .youtube(let id):
            let key = key
            Task {
                // yt-dlp fails now and then on a slow network: it is tried again after these delays.
                for delay in [0, 5, 15] {
                    try? await Task.sleep(for: .seconds(delay))
                    guard self.key == key else { return }
                    if let url = await YouTubeStreams.stream(id) {
                        guard self.key == key else { return }
                        inStep = true
                        load(url, background: true)
                        return
                    }
                }
            }
        case nil:
            break
        }
    }

    /// Follows the music: plays and pauses with it, and keeps a YouTube video at the track's position.
    func follow(playing: Bool) {
        if playing != self.playing {
            self.playing = playing
            apply()
        }
    }

    /// Puts a YouTube video back in step with the track when it has drifted.
    func keepInStep() {
        guard inStep, active, let player, player.currentItem?.status == .readyToPlay else { return }
        let trackPosition = position()
        if abs(player.currentTime().seconds - trackPosition) > Self.youtubeDrift {
            player.seek(
                to: CMTime(seconds: trackPosition, preferredTimescale: 600),
                toleranceBefore: .zero,
                toleranceAfter: .zero
            )
        }
    }

    private func apply() {
        guard let player else { return }
        if active { player.play() } else { player.pause() }
    }

    private func setPlace(_ newPlace: VideoPlace?) {
        place = newPlace
        onPlace(newPlace)
    }

    private func clear() {
        observers = []
        if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
        endObserver = nil
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
        shown = false
        size = .zero
        inStep = false
        setPlace(nil)
    }

    /// A music video always goes to the background; another video goes there only if it is wide.
    private func load(_ url: URL, background: Bool) {
        let item = AVPlayerItem(url: url)
        // A plain MP4 (YouTube's) is otherwise fetched far ahead, all of it kept in memory.
        item.preferredForwardBufferDuration = 10
        // Only as sharp as the screen it fills: a smaller stream is less to fetch and decode.
        item.preferredMaximumResolution =
            NSScreen.main.map { screen in
                screen.frame.size.applying(.init(scaleX: screen.backingScaleFactor, y: screen.backingScaleFactor))
            } ?? .zero
        let newPlayer = AVPlayer(playerItem: item)
        newPlayer.isMuted = true
        newPlayer.preventsDisplaySleepDuringVideoPlayback = false
        player = newPlayer
        let key = self.key
        observers.append(
            item.observe(\.status) { [weak self] item, _ in
                DispatchQueue.main.async {
                    guard let self, self.key == key else { return }
                    switch item.status {
                    case .readyToPlay:
                        let size = item.presentationSize
                        self.size = size
                        let wide = background || (size.height > 0 && size.width / size.height > 1.2)
                        self.setPlace(wide ? .background : .tile)
                        if self.inStep {
                            newPlayer.seek(to: CMTime(seconds: self.position(), preferredTimescale: 600))
                        }
                        self.apply()
                    case .failed:
                        self.clear()  // the cover stays
                    default:
                        break
                    }
                }
            }
        )
        observers.append(
            newPlayer.observe(\.timeControlStatus) { [weak self] player, _ in
                DispatchQueue.main.async {
                    if player.timeControlStatus == .playing, self?.key == key { self?.shown = true }
                }
            }
        )
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak newPlayer] _ in
            newPlayer?.seek(to: .zero)
            newPlayer?.play()
        }
    }
}

/// An AVPlayer's picture, filling its frame as the gravity says.
struct PlayerLayerView: NSViewRepresentable {
    let player: AVPlayer
    let gravity: AVLayerVideoGravity

    func makeNSView(context: Context) -> PlayerNSView {
        let view = PlayerNSView()
        view.playerLayer.player = player
        view.playerLayer.videoGravity = gravity
        return view
    }

    func updateNSView(_ view: PlayerNSView, context: Context) {
        if view.playerLayer.player !== player { view.playerLayer.player = player }
        view.playerLayer.videoGravity = gravity
    }

    final class PlayerNSView: NSView {
        let playerLayer = AVPlayerLayer()

        override init(frame: NSRect) {
            super.init(frame: frame)
            wantsLayer = true
            layer = playerLayer
        }

        required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

        override func layout() {
            super.layout()
            playerLayer.frame = bounds
        }
    }
}

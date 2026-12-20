import AppKit

/// The app's icon in the Dock: while the track has its music video, the yellow spark between the braces turns
/// into a yellow play triangle.
@MainActor
enum DockIcon {
    /// The icon's dark square in the 1024-point icon, as build/icon.icns has it.
    private static let square = CGRect(x: 100, y: 100, width: 824, height: 824)
    private static let background = NSColor(red: 17 / 255, green: 5 / 255, blue: 3 / 255, alpha: 1)
    private static let yellow = NSColor(red: 1, green: 238 / 255, blue: 0, alpha: 1)
    private static var videoIcon: NSImage?
    private static var showsVideo = false

    static func show(video: Bool) {
        guard video != showsVideo else { return }
        showsVideo = video
        if video {
            videoIcon = videoIcon ?? makeVideoIcon()
            NSApp.applicationIconImage = videoIcon
        } else {
            NSApp.applicationIconImage = nil  // the bundle's icon
        }
    }

    /// The bundle's icon with the spark painted over and the triangle drawn in its place.
    private static func makeVideoIcon() -> NSImage? {
        guard let original = NSImage(named: NSImage.applicationIconName) else { return nil }
        let side: CGFloat = 1024
        return NSImage(size: NSSize(width: side, height: side), flipped: true) { bounds in
            original.draw(in: bounds)
            // From the 24-point box of the icon's SVG, whose y runs down as here.
            let scale = square.width / 24
            let point = { (x: CGFloat, y: CGFloat) in
                CGPoint(x: square.minX + x * scale, y: square.minY + y * scale)
            }
            let spark = CGRect(origin: point(7.4, 8.5), size: CGSize(width: 9.2 * scale, height: 8.7 * scale))
            background.setFill()
            spark.fill()
            let triangle = NSBezierPath()
            triangle.move(to: point(10.4, 9.3))
            triangle.line(to: point(15.2, 12))
            triangle.line(to: point(10.4, 14.7))
            triangle.close()
            triangle.lineJoinStyle = .round
            triangle.lineWidth = 0.8 * scale
            yellow.set()
            triangle.fill()
            triangle.stroke()
            return true
        }
    }
}

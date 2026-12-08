import AppKit
import SwiftUI

enum ClockPhase {
    case day, evening, night

    /// The minutes of the day at which the clock turns orange and red, and back to white; a build
    /// with `scripts/build-app.sh --personal` keeps its author's own hours.
    #if PERSONAL
    private static let eveningStart = 10 * 60 + 30
    private static let nightStart = 11 * 60
    private static let dayStart = 12 * 60
    #else
    private static let eveningStart = 21 * 60
    private static let nightStart = 23 * 60
    private static let dayStart = 7 * 60
    #endif

    /// From the first minute of the day up to the second, past midnight when the second comes first.
    private static func within(_ minute: Int, _ start: Int, _ end: Int) -> Bool {
        start <= end ? minute >= start && minute < end : minute >= start || minute < end
    }

    init(_ date: Date) {
        let time = Calendar.current.dateComponents([.hour, .minute], from: date)
        let minute = (time.hour ?? 0) * 60 + (time.minute ?? 0)
        if Self.within(minute, Self.nightStart, Self.dayStart) {
            self = .night
        } else if Self.within(minute, Self.eveningStart, Self.nightStart) {
            self = .evening
        } else {
            self = .day
        }
    }

    var color: Color {
        switch self {
        case .day: .white
        case .evening: Color(hex: "#FF9A3D")
        case .night: Color(hex: "#FF4D4D")
        }
    }

    /// The text's shadow, as `text-shadow` (whose blur is twice SwiftUI's radius).
    var shadow: (color: Color, radius: CGFloat, y: CGFloat) {
        switch self {
        case .day: (.black.opacity(0.35), 12, 2)
        case .evening: (Color(red: 1, green: 154 / 255, blue: 61 / 255).opacity(0.45), 14, 0)
        case .night: (Color(red: 1, green: 77 / 255, blue: 77 / 255).opacity(0.55), 16, 0)
        }
    }
}

/// The local time, HH:MM, white by day, orange in the evening and red at night. It changes on the
/// minute, playing or not.
struct ClockView: View {
    let size: CGFloat
    private let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion

    private static let format: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "HH:mm"
        return formatter
    }()

    /// Where the tops of the digits are in the 64 pt block, which the text overflows, centered.
    static func digitsTop(_ size: CGFloat) -> CGFloat {
        guard let font = NSFont(name: "IBMPlexSans-SmBld", size: size) else { return 0 }
        let lineHeight = font.ascender - font.descender + font.leading
        return (64 - lineHeight) / 2 + font.ascender - font.capHeight
    }

    var body: some View {
        let digitsTop = Self.digitsTop(size)
        TimelineView(.everyMinute) { context in
            let time = Self.format.string(from: context.date)
            let phase = ClockPhase(context.date)
            let shadow = phase.shadow
            Text(time)
                .font(Fonts.sans(size, .semibold))
                .monospacedDigit()
                .tracking(-0.03 * size)
                .lineLimit(1)
                .fixedSize()
                .foregroundStyle(phase.color)
                .shadow(color: shadow.color, radius: shadow.radius, y: shadow.y)
                .animation(reduceMotion ? nil : .easeInOut(duration: 1.5), value: phase)
                // The digits are taller than the block, which keeps the bar at its height.
                .frame(height: 64)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(time)
                .accessibilityAddTraits(.updatesFrequently)
        }
        // The bar's buttons line up with the tops of the digits.
        .alignmentGuide(.top) { dimensions in dimensions[.top] + digitsTop }
    }
}

/// The weather and the air next to the clock: the sky's symbol and the temperature, and under them
/// the US AQI with a dot of its level's color, as on the author's watch. In the clock's colors in
/// the evening and at night. Nothing while the service has sent no weather, or only a stale one.
struct WeatherView: View {
    @Environment(PlayerModel.self) private var model
    let size: CGFloat

    /// A reading older than this isn't shown: the service fetches one every quarter of an hour.
    private static let staleAfter: TimeInterval = 3 * 3600

    /// US AQI levels 1…5; the two top US bands (201–300, 301+) make one.
    private static let aqiColors = ["#6EE7A8", "#C8EC6C", "#FFD166", "#FF9F5A", "#FF6B81"].map { Color(hex: $0) }

    var body: some View {
        TimelineView(.everyMinute) { context in
            if let weather = model.weather,
                context.date.timeIntervalSince1970 - weather.updatedAt / 1000 < Self.staleAfter
            {
                content(weather, phase: ClockPhase(context.date))
            }
        }
        .alignmentGuide(.top) { dimensions in dimensions[.top] + ClockView.digitsTop(size) }
    }

    private func content(_ weather: WeatherInfo, phase: ClockPhase) -> some View {
        let degrees = 0.36 * size
        let small = max(14, 0.19 * size)
        let tint = phase == .day ? Color.white : phase.color
        return VStack(alignment: .leading, spacing: 0.06 * size) {
            HStack(spacing: 0.1 * size) {
                Group {
                    if phase == .day {
                        Image(systemName: Self.symbol(weather)).symbolRenderingMode(.multicolor)
                    } else {
                        Image(systemName: Self.symbol(weather)).foregroundStyle(tint)
                    }
                }
                .font(.system(size: 0.3 * size, weight: .medium))
                Text(Self.degrees(weather.temperature))
                    .font(Fonts.sans(degrees, .semibold))
                    .monospacedDigit()
                    .tracking(-0.02 * degrees)
                    .foregroundStyle(tint)
            }
            if let aqi = weather.aqi {
                HStack(spacing: 8) {
                    Circle().fill(Self.aqiColor(aqi)).frame(width: 0.4 * small, height: 0.4 * small)
                    Text("AQI \(aqi)")
                        .font(Fonts.sans(small, .medium))
                        .monospacedDigit()
                        .foregroundStyle(tint.opacity(0.72))
                }
            }
        }
        .lineLimit(1)
        .fixedSize()
        .shadow(color: .black.opacity(0.35), radius: 12, y: 2)
        // As tall as the clock's block, which the text overflows, centered, so the two line up.
        .frame(height: 64)
        .padding(.leading, 0.3 * size)
        .help(Self.details(weather))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Self.details(weather))
    }

    static func degrees(_ value: Int) -> String {
        value > 0 ? "+\(value)°" : value < 0 ? "−\(-value)°" : "0°"
    }

    static func aqiColor(_ aqi: Int) -> Color {
        let level = aqi <= 50 ? 0 : aqi <= 100 ? 1 : aqi <= 150 ? 2 : aqi <= 200 ? 3 : 4
        return aqiColors[level]
    }

    static func symbol(_ weather: WeatherInfo) -> String {
        let night = weather.night
        switch weather.sky {
        case "clear": return night ? "moon.stars.fill" : "sun.max.fill"
        case "partly", "cloudy": return night ? "cloud.moon.fill" : "cloud.sun.fill"
        case "rain": return night ? "cloud.moon.rain.fill" : "cloud.rain.fill"
        case "downpour": return "cloud.heavyrain.fill"
        case "storm": return "cloud.bolt.rain.fill"
        case "snow": return "cloud.snow.fill"
        case "sleet": return "cloud.sleet.fill"
        case "fog": return "cloud.fog.fill"
        default: return "cloud.fill"
        }
    }

    /// "Москва: Ясно, +1°, feels like −2°. Air: AQI 42 (Open-Meteo)", in Yandex's words for the sky.
    static func details(_ weather: WeatherInfo) -> String {
        var text = weather.place.isEmpty ? "" : "\(weather.place): "
        text += "\(weather.description), \(degrees(weather.temperature))"
        if weather.feelsLike != weather.temperature {
            text += ", feels like \(degrees(weather.feelsLike))"
        }
        if let aqi = weather.aqi {
            text += ". Air: AQI \(aqi)"
            if let source = weather.airSource, !source.isEmpty { text += " (\(source))" }
        }
        return text
    }
}

import SwiftUI
import CoreGraphics

/// The Taste tab's page background: a clear field (white; near-black in
/// dark mode) with soft glows of the page color around the edges, plus a
/// film-grain overlay (2026-11-06 redesign, after Apple Music Replay /
/// YouTube Recap references). Replaced the hero-only "aurora" washes.
///
/// How it got here (Jun's feedback, in order): three vivid hues → "too vivid
/// and various"; one pale tint → "too white"; a deeper tint → "too low
/// contrast, clear the middle with white"; a white middle column → "too
/// vertical, make it more natural, colors on the edge with some randomness".
///
/// Glows are placed per page from a seeded generator, so a page always
/// looks the same but no two pages match. Glows on a seam (the line between
/// page i and i + 1) come from that seam's seed and are drawn half on each
/// page, so swiping still reads as one continuous sheet.
struct TasteGrainBackground: View {
    let palette: TasteGrainPalette
    let page: Int

    @Environment(\.colorScheme) private var colorScheme

    private struct Glow {
        let x: Double, y: Double   // center, in page units (may sit off-page)
        let radius: Double         // in page widths
        let color: Color
    }

    private func glows(dark: Bool) -> [Glow] {
        let colors = [palette.edge(dark: dark), palette.accent(dark: dark), palette.base(dark: dark)]
        var out: [Glow] = []
        // Seam glows, centered just past the top/bottom edge.
        for (seam, y) in [(page, -0.03), (page + 1, 1.03)] {
            var rng = SeededRandom(seed: UInt64(bitPattern: Int64(seam)) &* 7919 &+ 17)
            for _ in 0..<(1 + Int(rng.next() * 2)) {
                out.append(Glow(x: 0.05 + rng.next() * 0.9, y: y, radius: 0.34 + rng.next() * 0.22,
                                color: colors[Int(rng.next() * 3) % 3]))
            }
        }
        // Side glows, this page only, centered just past the left/right edge.
        var rng = SeededRandom(seed: UInt64(bitPattern: Int64(page)) &* 104729 &+ 3)
        for left in [true, false] where rng.next() < 0.85 {
            let x = left ? -0.1 - rng.next() * 0.08 : 1.1 + rng.next() * 0.08
            out.append(Glow(x: x, y: 0.22 + rng.next() * 0.56, radius: 0.38 + rng.next() * 0.22,
                            color: colors[Int(rng.next() * 3) % 3]))
        }
        // The hero (first) page gets more color (Jun): larger glows over its
        // top two-thirds and sides. Its bottom seam is left alone, so the
        // swipe into page 2 still lines up.
        if page == 0 {
            var hero = SeededRandom(seed: 0xC0FFEE)
            out.append(Glow(x: 0.1 + hero.next() * 0.2, y: -0.06, radius: 0.62 + hero.next() * 0.12, color: colors[0]))
            out.append(Glow(x: 0.75 + hero.next() * 0.2, y: 0.02 + hero.next() * 0.08, radius: 0.6 + hero.next() * 0.12, color: colors[1]))
            out.append(Glow(x: -0.12, y: 0.42 + hero.next() * 0.12, radius: 0.55, color: colors[2]))
            out.append(Glow(x: 1.12, y: 0.55 + hero.next() * 0.1, radius: 0.5, color: colors[0]))
        }
        return out
    }

    var body: some View {
        let dark = colorScheme == .dark
        GeometryReader { geo in
            let w = geo.size.width, h = geo.size.height
            ZStack {
                palette.clear(dark: dark)
                ForEach(Array(glows(dark: dark).enumerated()), id: \.offset) { _, glow in
                    let d = glow.radius * w * 2
                    RadialGradient(colors: [glow.color, glow.color.opacity(0.45), glow.color.opacity(0)],
                                   center: .center, startRadius: 0, endRadius: d / 2)
                        .frame(width: d, height: d * 1.25)
                        .position(x: glow.x * w, y: glow.y * h)
                }
            }
            .frame(width: w, height: h)
            .clipped()
        }
        .overlay {
            Image(decorative: TasteGrain.noise, scale: 2)
                .resizable(resizingMode: .tile)
                .blendMode(.overlay)
                .opacity(dark ? 0.22 : 0.3)
        }
        .ignoresSafeArea()
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// SplitMix64: a tiny deterministic generator, so glow placement is stable
/// across renders and launches.
private struct SeededRandom {
    var state: UInt64
    init(seed: UInt64) { state = seed }
    /// Uniform in [0, 1).
    mutating func next() -> Double {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        z ^= z >> 31
        return Double(z >> 11) / Double(UInt64(1) << 53)
    }
}

/// Two neighboring hues: the user's top world (its color on the score
/// Spectrum, same as the taste map) and one 35° along from it.
struct TasteGrainPalette: Equatable {
    let hue: Double
    let accentHue: Double

    /// `scores`: average score of the user's top worlds, biggest first.
    init(worldScores scores: [Double]) {
        hue = Self.clean(Spectrum.hue(score: scores.first ?? 5))
        // The neighbor 35° along -- or 35° the other way if that lands in
        // the green band (e.g. amber + 35 would be yellow-green).
        let forward = hue + 35
        accentHue = Self.isGreen(forward) ? Self.normalize(hue - 35) : Self.normalize(forward)
    }

    func base(dark: Bool) -> Color {
        dark ? Spectrum.oklch(lightness: 0.24, chroma: 0.045, hue: hue)
             : Spectrum.oklch(lightness: 0.84, chroma: 0.09, hue: hue)
    }

    /// The page field: white, or a near-black tint in dark mode.
    func clear(dark: Bool) -> Color {
        dark ? Spectrum.oklch(lightness: 0.16, chroma: 0.02, hue: hue) : .white
    }

    func edge(dark: Bool) -> Color {
        dark ? Spectrum.oklch(lightness: 0.30, chroma: 0.07, hue: hue)
             : Spectrum.oklch(lightness: 0.78, chroma: 0.13, hue: hue)
    }

    func accent(dark: Bool) -> Color {
        dark ? Spectrum.oklch(lightness: 0.42, chroma: 0.11, hue: accentHue)
             : Spectrum.oklch(lightness: 0.74, chroma: 0.16, hue: accentHue)
    }

    /// No greens on the Taste pages (Jun, 2026-11-06: "just don't use
    /// green"). OKLCh 95-210° spans yellow-green through teal; the warm side
    /// moves to amber, the cool side to blue. Most users' top world scores
    /// ~3.8 (teal, 196°), so most reports come out blue.
    private static let greenBand: ClosedRange<Double> = 95...210

    private static func normalize(_ h: Double) -> Double {
        var x = h.truncatingRemainder(dividingBy: 360)
        if x < 0 { x += 360 }
        return x
    }

    private static func isGreen(_ h: Double) -> Bool { greenBand.contains(normalize(h)) }

    private static func clean(_ h: Double) -> Double {
        let x = normalize(h)
        guard isGreen(x) else { return x }
        return x < 150 ? 75 : 228
    }
}

/// One shared 256px tile of monochrome noise, tiled over every page.
enum TasteGrain {
    static let noise: CGImage = {
        let size = 256
        var state: UInt64 = 0x5EED_7A57
        var pixels = [UInt8](repeating: 0, count: size * size * 4)
        for i in 0..<(size * size) {
            state = state &* 6364136223846793005 &+ 1442695040888963407
            let v = UInt8(truncatingIfNeeded: state >> 56)
            pixels[i * 4] = v; pixels[i * 4 + 1] = v; pixels[i * 4 + 2] = v; pixels[i * 4 + 3] = 255
        }
        let context = CGContext(
            data: &pixels, width: size, height: size, bitsPerComponent: 8, bytesPerRow: size * 4,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        )!
        return context.makeImage()!
    }()
}

/// Element colors for the Taste pages, derived from the same palette as the
/// background so charts, cards and text belong to the page (2026-11-06).
/// Scores are single-hue on these pages -- pale (low) to deep (high) in the
/// page's own hue -- instead of the app-wide red→blue Spectrum ramp; cards
/// are frosted (translucent) so the gradient shows through.
///
/// Every color is resolved for an explicit `dark` flag rather than adapting
/// to the trait, so a share card rendered off-screen (ImageRenderer has no
/// trait of its own) gets exactly the colors it was built with.
struct TasteTheme {
    let palette: TasteGrainPalette
    let dark: Bool

    private var hue: Double { palette.hue }
    private func c(_ l: Double, _ ch: Double, _ h: Double? = nil) -> Color {
        Spectrum.oklch(lightness: l, chroma: ch, hue: h ?? hue)
    }

    // Text
    var ink: Color { dark ? c(0.96, 0.015) : c(0.24, 0.035) }
    var muted: Color { ink.opacity(0.64) }
    /// Text on an `ink`-filled pill (tooltips).
    var inverseInk: Color { dark ? c(0.22, 0.03) : .white }

    // Lines and cards
    var line: Color { ink.opacity(dark ? 0.16 : 0.13) }
    var card: Color { dark ? Color.black.opacity(0.22) : Color.white.opacity(0.55) }
    /// An ink hairline in light mode -- a white one vanished once the page
    /// middle went white.
    var cardStroke: Color { dark ? Color.white.opacity(0.10) : ink.opacity(0.09) }

    // Data
    /// Primary data color (bars, your dot, gauge, peak month).
    var accent: Color { dark ? c(0.80, 0.11) : c(0.36, 0.12) }
    /// The paler partner of `accent` (below-average bars, inactive marks).
    var accentSoft: Color { dark ? c(0.62, 0.08) : c(0.58, 0.08) }
    /// The palette's neighboring hue, for a second data series.
    var accent2: Color { dark ? c(0.76, 0.12, palette.accentHue) : c(0.45, 0.13, palette.accentHue) }

    /// Single-hue score ramp: 0.5 → pale, 5.0 → deep. Both ends kept well
    /// clear of the background's own lightness (light bg ≈ L 0.74–0.84, dark
    /// ≈ 0.24–0.42) -- a ramp that started near the bg made low scores and
    /// below-average bars vanish into a same-hue page (Jun, 2026-11-06).
    func score(_ s: Double) -> Color {
        let t = min(max((s - 0.5) / 4.5, 0), 1)
        return dark ? c(0.52 + 0.32 * t, 0.05 + 0.09 * t) : c(0.66 - 0.34 * t, 0.05 + 0.08 * t)
    }
    /// Score badge: pale fill + deep number.
    func scoreFill(_ s: Double) -> Color { dark ? c(0.32, 0.05) : c(0.93, 0.04) }
    func scoreNumber(_ s: Double) -> Color { accent }

    /// Categorical slots (countries, scenes): shades of the two page hues.
    func category(_ i: Int) -> Color {
        let slots: [Color] = [accent, accent2, accentSoft,
                              dark ? c(0.64, 0.09, palette.accentHue) : c(0.60, 0.09, palette.accentHue),
                              ink.opacity(0.45)]
        return slots[((i % slots.count) + slots.count) % slots.count]
    }
    /// The "everything else" slice.
    var other: Color { ink.opacity(0.22) }
}

private struct TasteThemeKey: EnvironmentKey {
    static let defaultValue = TasteTheme(palette: TasteGrainPalette(worldScores: []), dark: false)
}

extension EnvironmentValues {
    var tasteTheme: TasteTheme {
        get { self[TasteThemeKey.self] }
        set { self[TasteThemeKey.self] = newValue }
    }
}

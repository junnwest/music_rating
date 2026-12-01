import SwiftUI
import Observation
import Supabase

/// Set to `true` only inside a `TasteShareCard` snapshot. Several charts
/// (`StackedBarView`, `ScoreRampChartView`, `ActivitySparkView`) grow their
/// bars in only once `onScrollVisibilityChange` reports them visible --
/// correct for the live, scrolling page, but that callback never fires
/// inside an `ImageRenderer` snapshot (there's no real scroll happening),
/// so left alone every bar would export at zero height. Read at the same
/// call sites that already gate on `UIAccessibility.isReduceMotionEnabled`,
/// which is exactly the existing precedent for "skip the animation, just
/// show the end state."
private struct IsTasteShareSnapshotKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    var isTasteShareSnapshot: Bool {
        get { self[IsTasteShareSnapshotKey.self] }
        set { self[IsTasteShareSnapshotKey.self] = newValue }
    }
}

// MARK: - ViewModel

@Observable
final class TasteViewModel {
    static let unlockThreshold = 25

    private(set) var ratingCount = 0
    private(set) var report: TasteProfileResponse?
    private(set) var isLoading = true
    // True only when the count fetch itself failed (timeout/network) -- kept
    // distinct from "below threshold" so a transient failure can't silently
    // masquerade as a low rating count and falsely show the lock screen to a
    // user who's well past it.
    private(set) var loadFailed = false
    private(set) var isRefreshing = false
    private var hasLoaded = false

    var isUnlocked: Bool { ratingCount >= Self.unlockThreshold }
    var remaining: Int   { max(0, Self.unlockThreshold - ratingCount) }

    private func fetchCount(table: String, userId: UUID) async -> Int? {
        (try? await supabase.from(table)
            .select("*", head: true, count: .exact).eq("user_id", value: userId).execute())?.count
    }

    func load() async {
        guard !hasLoaded else { return }
        guard let user = supabase.auth.currentUser else { isLoading = false; return }
        isLoading = true
        loadFailed = false

        // A cheap count only, just to decide the unlock gate. Albums only (2026-10-11),
        // like the rest of Taste and the profile's "Rated" stat.
        // The report itself comes from web's own /api/taste/profile (one algorithm, one
        // source of truth) -- kicked off here, in parallel with the counts, rather than
        // after them: most visits ARE already unlocked (25 ratings is a low bar), so
        // waiting for the cheap counts to resolve before even starting the report fetch
        // (by far the slower of the two -- a full report computation, not a row count)
        // turned this into a needless waterfall for the common case. Simply never
        // awaited (auto-cancelled) for the rare still-locked visitor.
        // No refresh=1: that skips the route's cache on every load, forcing a full
        // recomputation per visit -- the exact Vercel-CPU bug fixed on web 2026-07-15.
        async let reportTask: TasteProfileResponse? = WebAPI.get("/api/taste/profile", authed: true)
        async let albumTask = fetchCount(table: "ratings", userId: user.id)
        var albumCount = await albumTask
        if albumCount == nil { albumCount = await fetchCount(table: "ratings", userId: user.id) }  // one retry
        guard let albumCount else {
            loadFailed = true
            isLoading = false
            return
        }
        ratingCount = albumCount

        if isUnlocked {
            report = await reportTask
            guard report != nil else {
                // Don't latch hasLoaded -- a failed report fetch must retry on next
                // visit/Retry tap, not freeze the view in a permanent broken state
                // (this exact bug: hasLoaded set before this fetch even ran meant a
                // one-time report failure got stuck forever, falling through to a
                // stale branch that showed the lock screen with a negative countdown).
                loadFailed = true
                isLoading = false
                return
            }
        }

        hasLoaded = true
        isLoading = false
    }

    /// `load()` only ever runs once per session (`hasLoaded`) -- fine for the report
    /// itself, but it means the lock screen's "X of 25" count never moved again after
    /// the user rated/unrated albums elsewhere in the app, even though the count query
    /// itself is cheap and instant. Called from every `.ratingChanged` post, in both
    /// directions -- NOT just while locked: a delete that drops the count back below
    /// threshold has to be able to re-lock a currently-unlocked session, so this can't
    /// early-return on `isUnlocked` the way an earlier version of this fix did.
    func refreshRatingCount() async {
        guard let user = supabase.auth.currentUser else { return }
        // Albums only, like `load()`.
        guard let albumCount = await fetchCount(table: "ratings", userId: user.id) else { return }
        ratingCount = albumCount

        if isUnlocked {
            // Crossed up into (or still) unlocked -- make sure there's a report to show;
            // don't re-fetch one that's already there (e.g. an unrelated score edit that
            // didn't change the count at all).
            if report == nil {
                report = await WebAPI.get("/api/taste/profile", authed: true)
                if report != nil { hasLoaded = true }
            }
        } else {
            // Dropped back below threshold -- clear the stale report so a later
            // re-unlock fetches a fresh one instead of showing what was true before
            // the delete. `isUnlocked` alone already re-locks the screen (TasteView's
            // branching checks it before ever looking at `report`); this just keeps
            // the two pieces of state consistent with each other.
            report = nil
            hasLoaded = false
        }
    }

    /// Manually bypasses the route's 60s cache -- the **only** path allowed to
    /// pass `refresh=1` (mirrors web's `page.tsx` Refresh button, and its
    /// explicit warning not to auto-bypass on every load, which burned Vercel
    /// CPU before it was removed 2026-07-15). Deliberately separate from
    /// `load()` rather than a parameter on it, so that guarantee holds
    /// structurally instead of by convention. Keeps the existing `report` on
    /// screen while in flight and on failure, rather than blanking the page.
    func refresh() async {
        guard !isRefreshing, isUnlocked else { return }
        isRefreshing = true
        if let fresh: TasteProfileResponse = await WebAPI.get("/api/taste/profile", authed: true, query: ["refresh": "1"]) {
            report = fresh
        }
        isRefreshing = false
    }
}

// MARK: - TasteView (root)

struct TasteView: View {
    var viewModel: TasteViewModel
    var onGoToAdd: (() -> Void)? = nil

    var body: some View {
        NavigationStack {
            Group {
                if viewModel.isLoading {
                    tasteLoader
                } else if viewModel.loadFailed {
                    tasteFailed
                } else if !viewModel.isUnlocked {
                    TasteLockView(ratingCount: viewModel.ratingCount, onGoToAdd: onGoToAdd)
                } else if let report = viewModel.report {
                    TasteReportView(
                        report: report,
                        isRefreshing: viewModel.isRefreshing,
                        onRefresh: { Task { await viewModel.refresh() } }
                    )
                } else {
                    // Unreachable via load() now (unlocked-but-no-report routes through
                    // loadFailed above) -- kept as a safety net so an unlocked user with
                    // a missing report never again sees the lock screen's nonsensical
                    // "rate N more" math instead of an honest failure state.
                    tasteFailed
                }
            }
            .navigationBarHidden(true)
        }
        .task { await viewModel.load() }
        .onReceive(NotificationCenter.default.publisher(for: .ratingChanged)) { _ in
            Task { await viewModel.refreshRatingCount() }
        }
    }

    private var tasteLoader: some View {
        ZStack {
            Color.sjCream.ignoresSafeArea()
            ProgressView().tint(Color.sjAmber)
        }
    }

    private var tasteFailed: some View {
        ZStack {
            Color.sjCream.ignoresSafeArea()
            VStack(spacing: 12) {
                Image("icon-wifi-off")
                    .renderingMode(.template)
                    .resizable().scaledToFit()
                    .frame(width: 36, height: 36)
                    .foregroundStyle(Color.sjBorder)
                Text("Couldn't load your taste progress.")
                    .font(.jakarta(15))
                    .foregroundStyle(Color.sjMuted)
                Button("Retry") {
                    Haptics.light()
                    Task { await viewModel.load() }
                }
                    .font(.jakarta(14, weight: .semibold))
                    .foregroundStyle(Color.sjAmber)
            }
        }
    }
}

// MARK: - Report

/// The graphical taste-analysis report — a direct port of web's Taste page
/// (2026-07-13 rebuild + 2026-07-17 territory bubbles): worlds as packed
/// bubbles, per-world sub-genre breakdowns, decade + score histograms with
/// mean markers, scene mix, canon reach, stat tiles, community dumbbells,
/// and disliked chips. Every chart carries web's plain-language sentence.
private struct TasteReportView: View {
    let report: TasteProfileResponse
    let isRefreshing: Bool
    let onRefresh: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    /// The hero page's own share button state -- every other section shares
    /// through `TastePageChrome`'s identical mechanism, but the hero page
    /// doesn't use that chrome (it has its own full-bleed layout), so
    /// it needs this one directly.
    @State private var pendingShare: TasteShareBox?
    /// "View N ratings" from the year / score / country charts -- port of
    /// web's bar drill-down. Ratings load once, on first open.
    @State private var drillStore = TasteDrillRatings()
    @State private var drillBucket: TasteDrillBucket?

    private var stats: TasteProfileResponse.TasteStats { report.stats }
    private var charts: TasteProfileResponse.TasteCharts { report.charts }

    private var hasMap: Bool { report.graph != nil && !(report.graph?.worlds.isEmpty ?? true) }

    /// Builds this profile's page sequence -- which sections this report has
    /// (same gating the old single-scroll layout used) plus an unnumbered
    /// hero page up front. Numbers stay sequential regardless of which
    /// optional pages are present, port of web's `nextNo()` counter. The
    /// pager itself shows an explicit "back to top" button on whichever page
    /// ends up last here (see `TastePagerContainer.body`'s bottom overlay) --
    /// no explicit outro page needed to hand off to it.
    private func buildPages(sceneShares: [(label: String, share: Double, color: Color)]) -> ([TastePageKind], [String]) {
        var kinds: [TastePageKind] = []
        var nos: [String] = []
        var n = 0
        func add(_ kind: TastePageKind, numbered: Bool = true) {
            kinds.append(kind)
            if numbered { n += 1; nos.append(String(format: "%02d", n)) } else { nos.append("") }
        }
        add(.hero, numbered: false)
        if hasMap { add(.map) }
        if !report.topAlbums.isEmpty { add(.hallOfFame) }
        add(.numbers)
        if charts.years.count > 1 && stats.meanYear != nil && stats.avgScore != nil { add(.years) }
        if charts.scoreDist.reduce(0, +) > 0 && stats.avgScore != nil { add(.score) }
        // Unconditional, not gated on `sceneShares` -- canon reach (merged
        // in below) never had a gating condition of its own, so this page
        // must keep appearing even on the rare profile with no scene data,
        // just without the scene half.
        add(.scene)
        if !report.standings.isEmpty { add(.standings) }
        if !report.disliked.isEmpty { add(.disliked) }
        return (kinds, nos)
    }

    var body: some View {
        let sceneShares = TasteViz.sceneShares(charts.scenes, color: theme.category)
        let (kinds, nos) = buildPages(sceneShares: sceneShares)

        return TastePagerContainer(count: kinds.count) { i, topInset, bottomInset in
            page(kinds[i], no: nos[i], sceneShares: sceneShares, topInset: topInset, bottomInset: bottomInset)
                // Every page gets the grainy taste gradient (2026-11-06). Each
                // page's bottom edge matches the next page's top, so there's
                // no seam to patch between pages.
                .background { TasteGrainBackground(palette: grainPalette, page: i) }
        }
        .environment(\.tasteTheme, theme)
        .sheet(item: $pendingShare) { box in
            SharePreviewSheet(covers: box.covers, fullScreen: { box.view })
        }
        .sheet(item: $drillBucket) { bucket in
            TasteBucketSheet(bucket: bucket, store: drillStore)
        }
    }

    /// A compact restatement of the hero page's own headline + stat row --
    /// not the full-bleed hero layout (`heroCard` fills an entire
    /// screen; `TasteShareCard` already gives every shared section its own
    /// cream card treatment, so reusing the full hero layout verbatim would
    /// double up on background/padding meant for two different contexts).
    /// Deliberately plain `Text`, not `heroStat`/`CountUpText` -- the
    /// count-up animates from 0 over ~0.9s on appear, and `SharePreviewSheet`
    /// snapshots the card within a frame or two of it appearing, so reusing
    /// it here would very likely export a card showing "0" for every stat.
    private var heroShareContent: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Taste Report")
                .font(.jakarta(10, weight: .black))
                .kerning(1.2)
                .textCase(.uppercase)
                .foregroundStyle(theme.ink.opacity(0.6))
            Spacer(minLength: 16)
            Text(report.clusters.count >= 2
                 ? String(format: String(localized: "Your taste lives in\n%d worlds."), report.clusters.count)
                 : String(localized: "Your taste lives in\none world."))
                .font(.jakarta(32, weight: .black))
                .foregroundStyle(theme.ink)
                .fixedSize(horizontal: false, vertical: true)
            Text(String(format: String(localized: "Based on %1$d ratings across %2$d genres, analyzed into %3$d worlds."),
                        report.ratingCount, report.totalTags, report.clusters.count))
                .font(.jakarta(13))
                .foregroundStyle(theme.muted)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 16)
            HStack(spacing: 16) {
                heroShareStat(value: report.ratingCount, label: String(localized: "rated"))
                Rectangle().fill(theme.accent.opacity(0.2)).frame(width: 1, height: 30)
                heroShareStat(value: report.totalTags, label: String(localized: "genres"))
                Rectangle().fill(theme.accent.opacity(0.2)).frame(width: 1, height: 30)
                heroShareStat(value: report.clusters.count, label: String(localized: "worlds"))
            }
            .padding(.bottom, 8)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private func heroShareStat(value: Int, label: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text("\(value)")
                .font(.jakarta(28, weight: .black))
                .foregroundStyle(theme.ink)
            Text(label)
                .font(.jakarta(11, weight: .bold))
                .kerning(0.6)
                .textCase(.uppercase)
                .foregroundStyle(theme.muted)
        }
    }

    /// One full-screen page's content, dispatched by kind. Everything but
    /// `.hero` is wrapped in the shared `TastePageChrome` (numbered title +
    /// lead + card), matching the old `ReportSection` chrome. `topInset`/
    /// `bottomInset` are the real status-bar/tab-bar clearance for this
    /// page to apply to its own *content* -- each page applies these
    /// itself, rather than the pager padding every row from the outside,
    /// so a page with its own full-bleed background (the pages'
    /// grain gradient) can still reach the actual screen edges instead of
    /// leaving a gap where that outer padding used to shrink it.
    @ViewBuilder
    private func page(_ kind: TastePageKind, no: String, sceneShares: [(label: String, share: Double, color: Color)],
                       topInset: CGFloat, bottomInset: CGFloat) -> some View {
        switch kind {
        case .hero:
            heroPage(topInset: topInset, bottomInset: bottomInset)
        case .map:
            if let graph = report.graph {
                TastePageChrome(
                    no: no,
                    title: String(localized: "Your taste map"),
                    lead: String(localized: "Tap a world to explore its sub-genres, then a sub-genre to see your albums and recommendations."),
                    topInset: topInset, bottomInset: bottomInset,
                    shareCovers: TasteMapView(data: graph).shareCoverURLs
                ) {
                    TasteMapView(data: graph)
                }
            }
        case .hallOfFame:
            TastePageChrome(no: no, title: String(localized: "Your #1 Album"), topInset: topInset, bottomInset: bottomInset,
                            shareCovers: report.topAlbums.compactMap { $0.coverUrl.flatMap(URL.init(string:)) }) {
                HallOfFameView(albums: report.topAlbums, score: report.topScore ?? report.topAlbums[0].score)
            }
        case .numbers:
            TastePageChrome(no: no, title: String(localized: "By the numbers"), topInset: topInset, bottomInset: bottomInset) {
                numbersContent
            }
        case .years:
            if let avgScore = stats.avgScore {
                TastePageChrome(no: no, title: String(localized: "Across the years"), lead: yearsLeadText,
                                 topInset: topInset, bottomInset: bottomInset) {
                    YearChartView(
                        years: charts.years,
                        avgScore: avgScore,
                        aboveLabel: String(localized: "above average"),
                        belowLabel: String(localized: "below average"),
                        paceLabel: String(localized: "pace"),
                        avgLabel: String(localized: "avg"),
                        onShowRatings: { drillBucket = $0 }
                    )
                }
            }
        case .score:
            TastePageChrome(no: no, title: String(localized: "How you score"), lead: scoreLeadText,
                             topInset: topInset, bottomInset: bottomInset) {
                ScoreRampChartView(
                    bins: charts.scoreDist,
                    mean: (pos: ((stats.avgScore ?? 0) - 0.25) / 5,
                           label: "\(String(localized: "avg")) \(String(format: "%.2f", stats.avgScore ?? 0))"),
                    legend: String(localized: "score"),
                    onShowRatings: { drillBucket = $0 }
                )
            }
        case .scene:
            // Canon reach merged in below (was its own page) -- user ask.
            // Canon has no gating condition of its own (always shown), so
            // it renders regardless; the scene half only renders -- and
            // only gets a divider above canon -- when there's scene data.
            // Wrapped in its own `ScrollView` since the combined height can
            // now exceed one screen (each half used to comfortably fit
            // alone) -- without it, `TastePageChrome`'s content frame
            // centers overflow vertically rather than pinning it to the
            // top, pushing content off *both* edges and rendering nothing
            // at all, confirmed live before adding this.
            TastePageChrome(no: no, title: String(localized: "Where your music comes from"),
                             lead: charts.countries.flatMap(TasteCountry.leadText)
                                ?? (sceneShares.isEmpty ? nil : sceneLeadText(sceneShares)),
                             topInset: topInset, bottomInset: bottomInset) {
                SceneCanonContent(sceneShares: sceneShares, countries: charts.countries,
                                  prestigeShare: stats.prestigeShare,
                                  onShowRatings: { drillBucket = $0 })
            }
        case .standings:
            TastePageChrome(
                no: no,
                title: String(localized: "You vs the community"),
                lead: String(localized: "How your average compares to the community's, genre by genre."),
                topInset: topInset, bottomInset: bottomInset
            ) {
                StandingsList(standings: sortedStandings)
            }
        case .disliked:
            TastePageChrome(no: no, title: String(localized: "Not your thing"), topInset: topInset, bottomInset: bottomInset) {
                FlowChips(items: report.disliked.map(\.display))
                    .padding(.top, 10)
            }
        }
    }

    private func heroPage(topInset: CGFloat, bottomInset: CGFloat) -> some View {
        heroCard(topInset: topInset, bottomInset: bottomInset)
    }

    // ── Hero ──

    /// The page gradients' hues, built from the user's top-3 worlds (see
    /// TasteGrainBackground). Replaced the hero-only aurora washes.
    private var grainPalette: TasteGrainPalette {
        TasteGrainPalette(worldScores: report.clusters.prefix(3).map { $0.avgScore ?? 3 })
    }

    /// Element colors matching the page gradient; handed to every page
    /// through the environment (see TasteTheme).
    private var theme: TasteTheme { TasteTheme(palette: grainPalette, dark: colorScheme == .dark) }

    /// The hero/title page's full-bleed content -- was a small rounded-rect
    /// "card" centered on an otherwise-empty page; now the background and
    /// content fill the whole screen, with the title/stats distributed by
    /// the two `Spacer`s rather than clustered at the top over dead space.
    private func heroCard(topInset: CGFloat, bottomInset: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top, spacing: 10) {
                Text("Taste Report")
                    .font(.jakarta(10, weight: .black))
                    .kerning(1.2)
                    .textCase(.uppercase)
                    .foregroundStyle(theme.ink.opacity(0.6))
                Spacer(minLength: 8)
                TasteShareButton {
                    Haptics.light()
                    pendingShare = TasteShareBox(view: AnyView(TasteShareCard(no: "", title: "") { heroShareContent }
                        .environment(\.tasteTheme, theme)))
                }
                Button(action: {
                    Haptics.light()
                    onRefresh()
                }) {
                    HStack(spacing: 6) {
                        if isRefreshing {
                            ProgressView().tint(theme.accent).scaleEffect(0.7)
                        } else {
                            Image("icon-rotate-cw")
                                .renderingMode(.template)
                                .resizable().scaledToFit()
                                .frame(width: 12, height: 12)
                        }
                        Text(isRefreshing ? String(localized: "Refreshing…") : String(localized: "Refresh"))
                            .font(.jakarta(12, weight: .semibold))
                    }
                    .foregroundStyle(theme.accent)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 6)
                    .background(theme.card.opacity(0.7))
                    .clipShape(Capsule())
                    .overlay(Capsule().stroke(theme.accent.opacity(0.25), lineWidth: 1))
                }
                .buttonStyle(.plain)
                .disabled(isRefreshing)
            }
            Spacer(minLength: 24)
            Text(report.clusters.count >= 2
                 ? String(format: String(localized: "Your taste lives in\n%d worlds."), report.clusters.count)
                 : String(localized: "Your taste lives in\none world."))
                .font(.jakarta(40, weight: .black))
                .foregroundStyle(theme.ink)
            Text(String(format: String(localized: "Based on %1$d ratings across %2$d genres, analyzed into %3$d worlds."),
                        report.ratingCount, report.totalTags, report.clusters.count))
                .font(.jakarta(14.5))
                .foregroundStyle(theme.ink.opacity(0.72))
                .padding(.top, 10)
            Spacer(minLength: 24)
            HStack(spacing: 20) {
                heroStat(value: report.ratingCount, label: String(localized: "rated"))
                Rectangle().fill(theme.ink.opacity(0.18)).frame(width: 1, height: 34)
                heroStat(value: report.totalTags, label: String(localized: "genres"))
                Rectangle().fill(theme.ink.opacity(0.18)).frame(width: 1, height: 34)
                heroStat(value: report.clusters.count, label: String(localized: "worlds"))
            }
        }
        .padding(.horizontal, 24)
        .padding(.top, 28 + topInset)
        .padding(.bottom, 40 + bottomInset)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private func heroStat(value: Int, label: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            CountUpText(value: value)
                .font(.jakarta(28, weight: .black))
                .foregroundStyle(theme.ink)
            Text(label)
                .font(.jakarta(11, weight: .bold))
                .kerning(0.6)
                .textCase(.uppercase)
                .foregroundStyle(theme.ink.opacity(0.6))
        }
    }

    // ── Release years ──

    private var yearsLeadText: String {
        let sd = Int((stats.sdYears ?? 0).rounded())
        return (stats.sdYears ?? 0) >= 12
            ? String(format: String(localized: "Your library centers on %1$d, but spans ±%2$d years — you roam freely across eras."), stats.meanYear ?? 0, sd)
            : String(format: String(localized: "Your library centers on %1$d and stays close (±%2$d years) — you know your era."), stats.meanYear ?? 0, sd)
    }

    // ── Score distribution ──

    private var scoreLeadText: String {
        let avg = stats.avgScore ?? 0
        let sd = stats.sdScore ?? 0
        return sd >= 0.9
            ? String(format: String(localized: "You average %1$@ but use the whole scale (±%2$@) — scores from you are earned."),
                     String(format: "%.2f", avg), String(format: "%.2f", sd))
            : String(format: String(localized: "You average %1$@ within a tight ±%2$@ band — a consistent, predictable scorer."),
                     String(format: "%.2f", avg), String(format: "%.2f", sd))
    }

    // ── Scene mix ──

    private func sceneLeadText(_ shares: [(label: String, share: Double, color: Color)]) -> String? {
        guard let lead = shares.max(by: { $0.share < $1.share }) else { return nil }
        return String(format: String(localized: "Your biggest source is the %1$@, at %2$d%% of what you rate."),
                       lead.label, Int((lead.share * 100).rounded()))
    }

    // ── Numbers (stat tiles + 12-month activity; top album is its own page) ──

    private var numbersContent: some View {
        VStack(alignment: .leading, spacing: 0) {
            let columns = [GridItem(.flexible(), spacing: 14), GridItem(.flexible(), spacing: 14)]
            LazyVGrid(columns: columns, spacing: 14) {
                StatTileView(
                    value: stats.avgScore.map { String(format: "%.2f", $0) } ?? "—",
                    label: String(localized: "average score"),
                    tip: String(localized: "The mean of every score you have given — where your ratings sit on average.")
                ) {
                    if let sd = stats.sdScore {
                        Text("±\(String(format: "%.2f", sd)) \(String(localized: "spread"))")
                            .font(.jakarta(10.5, weight: .semibold))
                            .foregroundStyle(theme.muted.opacity(0.8))
                    }
                }
                StatTileView(
                    value: stats.median.map { String(format: "%.1f", $0) } ?? "—",
                    label: String(localized: "median score"),
                    tip: String(localized: "Your middle score: half your ratings fall above it, half below. Less swayed by extremes than the average.")
                ) {
                    if let hint = skewHint {
                        Text(hint)
                            .font(.jakarta(10.5, weight: .semibold))
                            .foregroundStyle(theme.muted.opacity(0.8))
                    }
                }
                StatTileView(
                    value: stats.effectiveGenres.map { String(format: "%.1f", $0) } ?? "—",
                    label: String(localized: "effective genres"),
                    tip: String(localized: "How many genres you effectively spread across, weighted by how much you rate each. Higher means a broader palette.")
                ) {
                    Text(String(format: String(localized: "across %d rated"), report.totalTags))
                        .font(.jakarta(10.5, weight: .semibold))
                        .foregroundStyle(theme.muted.opacity(0.8))
                }
                StatTileView(
                    value: stats.communityDelta.map { "\($0 >= 0 ? "+" : "−")\(String(format: "%.2f", abs($0)))" } ?? "—",
                    label: String(localized: "vs. the crowd"),
                    tip: String(localized: "How your scores compare with the community average on the same albums. Positive means you rate more generously than the crowd.")
                ) {
                    if let hint = crowdHint {
                        Text(hint)
                            .font(.jakarta(10.5, weight: .semibold))
                            .foregroundStyle(crowdHintColor)
                    }
                }
            }
            .padding(.top, 28)
            VStack(alignment: .leading, spacing: 10) {
                Text(String(localized: "12-month activity"))
                    .font(.jakarta(12, weight: .bold))
                    .foregroundStyle(theme.muted)
                ActivitySparkView(timeline: charts.timeline, peakIndex: charts.peakMonthIndex, monthLabel: monthTooltipLabel)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 20)
            .background(theme.card)
            .clipShape(RoundedRectangle(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16).stroke(theme.cardStroke, lineWidth: 1))
            .padding(.top, 14)
        }
    }

    /// Median-vs-mean skew read: which way the score distribution leans.
    /// Negative moment-skew = a long tail of harsh scores below a generous
    /// hump. Port of web's `skewHint()` (page.tsx).
    private var skewHint: String? {
        guard let skew = stats.skew, stats.median != nil, stats.avgScore != nil else { return nil }
        if abs(skew) < 0.25 { return String(localized: "evenly balanced") }
        return skew < 0
            ? String(localized: "clusters high, harsh tail")
            : String(localized: "clusters low, generous tail")
    }

    /// Turns the signed community gap into a plain-language grader read.
    /// Port of web's `crowdHint()` (page.tsx).
    private var crowdHint: String? {
        guard let delta = stats.communityDelta else { return nil }
        if abs(delta) < 0.05 { return String(localized: "right in line") }
        return delta > 0 ? String(localized: "a softer grader") : String(localized: "a tougher grader")
    }

    private var crowdHintColor: Color {
        guard let delta = stats.communityDelta, abs(delta) >= 0.05 else { return theme.muted.opacity(0.8) }
        return delta > 0 ? theme.accent : theme.accentSoft
    }

    /// "Aug 2026" -- full month + year for `ActivitySparkView`'s drag tooltip.
    private func monthTooltipLabel(_ month: String) -> String {
        let parts = month.split(separator: "-")
        guard parts.count == 2, let m = Int(parts[1]) else { return month }
        var comps = DateComponents(); comps.month = m
        let date = Calendar.current.date(from: comps) ?? Date()
        let fmt = DateFormatter(); fmt.dateFormat = "MMM"
        return "\(fmt.string(from: date)) \(parts[0])"
    }

    // ── Standings ──

    /// Sorted by how far the user diverges above the community -- the story
    /// the section is telling, not RPC row order (matches web).
    private var sortedStandings: [TasteProfileResponse.GenreStandingRow] {
        report.standings.sorted { ($0.userAvg - $0.communityAvg) > ($1.userAvg - $1.communityAvg) }
    }
}

// MARK: - Haptics

/// Thin wrapper over `UIFeedbackGenerator` -- centralizes the taps the Taste
/// tab fires (page snap, dot/card jump, tap-to-reveal, map drill-in) so the
/// feel stays consistent instead of each call site picking its own
/// generator/style. Internal, not file-private: `TasteMapView.swift` uses it
/// too.
enum Haptics {
    static func light() { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
    static func medium() { UIImpactFeedbackGenerator(style: .medium).impactOccurred() }
    static func selection() { UISelectionFeedbackGenerator().selectionChanged() }
}

// MARK: - Full-screen pager

/// One swipeable "page" of the taste report -- an unnumbered hero up front,
/// then every gated section from the old single-scroll report (now one
/// section per screen instead of one card in a long scroll). The pager
/// shows an explicit "back to top" button on whichever of these ends up
/// last, rather than auto-wrapping past it.
private enum TastePageKind {
    case hero, map, hallOfFame, numbers, years, score, scene, standings, disliked
}

/// True one-swipe-one-page paging -- every gesture moves at most one page,
/// like `UIScrollView.isPagingEnabled`. Landed on this type for:
///
/// 1. "the scroll shouldn't be continuous... a single vertical swipe
///    should go to the section right below and snap almost immediately."
///    The built-in `.scrollTargetBehavior(.paging)` snaps to the nearest
///    multiple of the container height from the system's *momentum-
///    projected* target -- for a hard flick that projection can land two
///    or three pages away, so one strong swipe could glide straight past
///    several sections instead of landing on the very next one. Fixed by
///    reducing that projection to its direction only, not its magnitude:
///    `rawDelta` (how far past `fromPage` the projected target landed, in
///    page units) decides *which way*, but the actual target is always
///    clamped to `fromPage` or one page beyond it.
///
/// (2026-09-23: this type used to also gate a wrap-around last-page-to-
/// first-page swipe behind extra resistance, landing on a `HalftoneLoopOverlay`
/// transition back to page 0 -- removed per user ask, replaced with an
/// explicit "back to top" button on the last page instead, see
/// `TastePagerContainer.body`'s bottom overlay. `HalftoneLoopOverlay`/
/// `HalftoneDot`/`SeededRNG` were deleted along with it -- nothing else used
/// them.)
///
/// A third attempt (now reverted) tried to make settle *speed* independent
/// of swipe speed too ("when i swipe slowly the motion also becomes slow"):
/// telling this type's own `target.rect` to stay put while separately
/// driving the real `UIScrollView.contentOffset` with a manual
/// `UIView.animate`. That broke the pager outright -- confirmed live, not
/// just reasoned: reporting `target.rect.origin.y = fromY` (i.e. "nothing
/// moved") left SwiftUI's own `scrollPosition(id:)` binding believing the
/// page genuinely hadn't changed, so on its next reconciliation pass it
/// re-asserted the *old* position, fighting the one-shot manual animation
/// and winning -- the pager was stuck on page 0, unable to advance at all.
///
/// A fourth attempt tried the same "freeze + hand off" shape but routed the
/// actual move through SwiftUI instead of raw UIKit: `target.rect` still
/// reported "nothing moved," and a `DispatchQueue.main.async`-deferred call
/// wrote `currentPage` directly (bypassing the `scrollPosition` binding's own
/// `set` closure, so nothing was left stale to re-assert), then drove an
/// explicit `withAnimation { proxy.scrollTo }`. This one didn't break --
/// but it froze the live drag's momentum to a dead stop at the moment of
/// release, then restarted motion from zero velocity a tick later once the
/// deferred call landed. Confirmed live as reading like an abrupt "commit"
/// no matter how long or gentle the animation that followed the freeze
/// was -- the stop-then-restart itself was the jarring part, not the
/// glide's own timing.
///
/// A fifth attempt tried reporting `target.rect` *truthfully* (the real
/// resolved page's offset, not a frozen "nothing moved") specifically to let
/// native scroll physics carry the settle straight out of the drag's
/// existing velocity, avoiding the fourth attempt's dead-stop-then-restart.
/// Reverted after two live regressions: (1) landing on the guarded
/// loop-trigger row went blank -- `runLoopTransition`'s cover animation
/// never appeared, because it only fires off `.onChange(of: currentPage)`,
/// and with nothing left writing `currentPage` directly (the fourth
/// attempt's deferred write was deleted along with its freeze),
/// `scrollPosition(id:)`'s own binding either never updated to the guarded
/// index or updated too late/unreliably for the debounce to catch it --
/// either way the invisible placeholder row (`Color.clear`) sat exposed
/// on screen with nothing covering it. (2) native decay-based settling is
/// *inherently* velocity-dependent -- the whole point of reporting the
/// target truthfully was to hand the glide to real physics -- so a hard
/// flick visibly completed faster than a gentle one, which read at the time
/// as a regression versus the fourth attempt's fixed duration.
///
/// Back to the fourth attempt's freeze + `withAnimation` shape after that,
/// with the curve/duration retuned across a few more rounds ("too fast now
/// again" after `.easeOut`; "still too strong" pointing at `commitThreshold`
/// below) -- until live testing surfaced the actual bug behind *all* of
/// those reports: `jump(to:proxy:)` wrote `currentPage` in the ambient,
/// unanimated transaction, one line above the `withAnimation` block that was
/// supposed to animate the move. `.scrollPosition(id:)`'s binding reads
/// `currentPage` directly, so that write let SwiftUI's own scroll
/// reconciliation snap to the destination immediately, before the explicit
/// animated `scrollTo` a moment later had anything left to visibly cover --
/// every duration and curve change up to that point was tuning an animation
/// that mostly wasn't playing. See `jump(to:proxy:)`'s own doc comment for
/// that fix.
///
/// That fix made the freeze-based glide visible for the first time -- and
/// exposed it for what it actually was: a fixed multi-second `withAnimation`
/// gliding across the *entire* page on every commit, nothing like the native
/// feed-paging feel of Reels/Shorts/TikTok it was meant to approximate.
/// Those apps are, per research into their underlying mechanism, ordinary
/// `UIScrollView`/`UICollectionView` paging (`isPagingEnabled`, or
/// `UICollectionViewCompositionalLayout`'s `.paging` orthogonal behavior) --
/// real velocity-driven deceleration physics, not a scripted animation.
///
/// A sixth attempt tried reporting `target.rect` truthfully (no freeze) with
/// `PagerScrollViewFinder`'s `decelerationRate` pushed toward the system's
/// own `.fast` preset, on the theory that this was now just native momentum
/// physics like any other paging scroll. Confirmed live as still too fast
/// and "doesn't feel like reels or shorts" -- at *any* `decelerationRate`
/// tried across every attempt so far (0.85 through `.fast`), independent of
/// the actual number. That pattern -- a UIKit-level property that never
/// once produced a perceptible difference no matter how far it moved --
/// points at the real explanation: a `target.rect` this type computes and
/// assigns by hand is not the same thing as SwiftUI's own built-in
/// `.paging` behavior's *own* resolved target, even when the two land on an
/// identical number. The system's own `.paging` almost certainly routes its
/// result through a genuine touch-momentum-continuing internal path that a
/// hand-set `target.rect` -- however it was computed -- never gets access
/// to; `decelerationRate` may only ever have applied to natural
/// direct-manipulation scrolling in the first place, not to any
/// programmatically-resolved target at all, which would explain why tuning
/// it never once produced a confirmed, repeatable effect on a committed
/// transition's felt speed across this whole file's history.
///
/// Landed here: delegate the actual resolution to `PagingScrollTargetBehavior`
/// itself -- the literal system behavior backing `.scrollTargetBehavior(.paging)`,
/// `TabView(.page)`, and (per the research above) real native paging feeds --
/// instead of re-deriving an equivalent target by hand. For the common case
/// (a swipe `.paging` already resolves to an adjacent page, which is most
/// swipes), `target.rect` is left completely untouched after that delegated
/// call, so whatever native-momentum treatment the system's own behavior
/// gets, this transition gets too. This type only steps in for the two
/// things `.paging` doesn't do on its own: capping a hard flick that would
/// otherwise skip multiple pages down to one (the original reason this type
/// exists at all), and the wrap-around row's extra resistance.
private struct LoopGuardedPaging: ScrollTargetBehavior {
    /// Deferred, explicit `currentPage` write -- see this type's own doc
    /// comment for why this stays even though `target.rect` is reported
    /// truthfully now: it's the only reliable trigger for the page-change
    /// haptic. Just a state write, not a move -- `TastePagerContainer` wires
    /// this directly to `currentPage = page`, not to `jump`.
    let onCommit: (Int) -> Void
    /// The real system paging behavior -- delegated to for its actual
    /// target resolution (see this type's own doc comment for why a
    /// hand-computed equivalent never produced a native feel no matter how
    /// `decelerationRate` was tuned against it).
    private let native = PagingScrollTargetBehavior.paging

    func updateTarget(_ target: inout ScrollTarget, context: ScrollTargetBehaviorContext) {
        let pageHeight = context.containerSize.height
        guard pageHeight > 0 else { return }

        let fromY = context.originalTarget.rect.origin.y
        let fromPage = (fromY / pageHeight).rounded()

        // Let `.paging` decide everything first: which direction, how
        // decisive the swipe needs to be, and -- for the common case below
        // -- the actual glide. This is the same decision logic (distance +
        // velocity) real Reels/Shorts-style paging uses, rather than a
        // hand-rolled threshold reimplementing it.
        native.updateTarget(&target, context: context)
        let nativePage = (target.rect.origin.y / pageHeight).rounded()

        // Cap a flick hard enough to make `.paging` want to skip multiple
        // pages down to exactly one -- the one thing `.paging` alone
        // doesn't give us (see this type's own doc comment). Anything
        // already within one page of `fromPage` (the common case) leaves
        // `target.rect` exactly as `.paging` resolved it, untouched.
        if nativePage > fromPage + 1 {
            target.rect.origin.y = (fromPage + 1) * pageHeight
        } else if nativePage < fromPage - 1 {
            target.rect.origin.y = (fromPage - 1) * pageHeight
        }

        let finalPage = (target.rect.origin.y / pageHeight).rounded()
        guard finalPage != fromPage else { return }
        let targetPage = Int(finalPage)
        DispatchQueue.main.async {
            onCommit(targetPage)
        }
    }
}

/// Sets the pager's `UIScrollView.decelerationRate`. Originally tuned well
/// below the system's own `.fast` preset (0.99) -- down to 0.85 -- to "make
/// the swipe feel snappier," but that turned out to overshoot badly: at 0.85
/// the glide after lifting a finger decays almost instantly, so the page
/// snap completes in a single abrupt jump instead of a smooth transition --
/// confirmed live as "way too fast." First reverted to the system's own
/// `.normal` preset (0.998) -- still confirmed live as "way too fast," so
/// pushed further still, to `0.9993`, then later (once `LoopGuardedPaging`
/// stopped freezing committed transitions -- see its own doc comment) all
/// the way to `0.9996`. Both of those rounds predate the discovery that
/// `jump(to:proxy:)` had a state-ordering bug making its animation mostly
/// invisible regardless of any curve or duration set anywhere in this file
/// (again, see `LoopGuardedPaging`'s doc comment) -- everything "confirmed
/// live" as too fast or too slow during that whole stretch was tuning
/// blind, against a mechanism that wasn't actually the one producing what
/// was on screen half the time.
///
/// Back to only covering the rejected-swipe bounce-back and the guarded-row
/// resistance reject (see `LoopGuardedPaging`'s own doc comment for why a
/// stretch of this rate's history briefly assumed, incorrectly, that it
/// also governed every committed transition's visible speed once that type
/// stopped freezing them -- confirmed live it never did, at any value tried
/// from 0.85 through `.fast`, which is exactly what led to delegating
/// committed transitions to `PagingScrollTargetBehavior.paging` directly
/// instead of hand-computing a target for this rate to apply to). Left at
/// `.fast` since the reject/bounce-back case is a real direct-manipulation
/// scroll this rate does genuinely apply to, and a quick bounce-back reads
/// better than a slow one.
///
/// This doesn't fight SwiftUI's own scroll reconciliation the way a manual
/// `contentOffset` override did (see `LoopGuardedPaging`'s doc comment for
/// that regression). SwiftUI's
/// `ScrollView` exposes no modifier for `decelerationRate`, so this places
/// an invisible, zero-size `UIView` inside the scroll content and walks its
/// `superview` chain to find the real `UIScrollView` SwiftUI creates under
/// the hood -- must live *inside* the scrollable content (not a
/// `.background{}` on the `ScrollView` itself, which composites as a
/// sibling, not a descendant -- confirmed live to never find anything).
///
/// Deferred to the next run-loop tick (`DispatchQueue.main.async`): reading
/// `superview` the instant `makeUIView` runs, before this view has actually
/// been inserted into the real hierarchy, would silently find nothing.
private struct PagerScrollViewFinder: UIViewRepresentable {
    func makeUIView(context: Context) -> UIView {
        let view = UIView(frame: .zero)
        view.isHidden = true
        view.isUserInteractionEnabled = false
        DispatchQueue.main.async { Self.apply(startingFrom: view) }
        return view
    }

    func updateUIView(_ uiView: UIView, context: Context) {
        DispatchQueue.main.async { Self.apply(startingFrom: uiView) }
    }

    private static func apply(startingFrom view: UIView) {
        var current: UIView? = view
        while let v = current {
            if let scrollView = v as? UIScrollView {
                scrollView.decelerationRate = .fast
                return
            }
            current = v.superview
        }
    }
}

/// Keeps a vertical list nested inside the Taste pager from fighting the
/// pager. Drop it in the inner `ScrollView`'s *content* (same placement rule
/// as `PagerScrollViewFinder`): it finds the inner `UIScrollView` and the
/// pager's above it, and while a drag is actually scrolling the inner list
/// it switches the pager's pan off, so reaching the end of a list never
/// flips the page underneath it (live feedback: "in scrollable elements it
/// interferes with entire page scroll"). A list that fits never takes the
/// drag at all -- pair with `.scrollBounceBehavior(.basedOnSize)` -- so the
/// page still swipes from anywhere on it. Internal: `TasteMapView.swift`
/// uses it too.
struct NestedScrollIsolator: UIViewRepresentable {
    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> UIView {
        let view = UIView(frame: .zero)
        view.isHidden = true
        view.isUserInteractionEnabled = false
        let coordinator = context.coordinator
        DispatchQueue.main.async { coordinator.attach(startingFrom: view) }
        return view
    }

    func updateUIView(_ uiView: UIView, context: Context) {
        let coordinator = context.coordinator
        DispatchQueue.main.async { coordinator.attach(startingFrom: uiView) }
    }

    static func dismantleUIView(_ uiView: UIView, coordinator: Coordinator) {
        coordinator.detach()
    }

    final class Coordinator: NSObject {
        private weak var inner: UIScrollView?
        private weak var outer: UIScrollView?

        func attach(startingFrom view: UIView) {
            var found: [UIScrollView] = []
            var current = view.superview
            while let v = current, found.count < 2 {
                if let scrollView = v as? UIScrollView { found.append(scrollView) }
                current = v.superview
            }
            guard found.count == 2 else { return }
            if inner !== found[0] {
                inner?.panGestureRecognizer.removeTarget(self, action: #selector(innerPanChanged(_:)))
                found[0].panGestureRecognizer.addTarget(self, action: #selector(innerPanChanged(_:)))
                inner = found[0]
            }
            outer = found[1]
        }

        func detach() {
            inner?.panGestureRecognizer.removeTarget(self, action: #selector(innerPanChanged(_:)))
            outer?.panGestureRecognizer.isEnabled = true
        }

        @objc private func innerPanChanged(_ pan: UIPanGestureRecognizer) {
            switch pan.state {
            case .began:
                // Only when the list really scrolls; a list that fits leaves
                // the drag to the pager.
                guard let inner, inner.contentSize.height > inner.bounds.height + 1 else { return }
                outer?.panGestureRecognizer.isEnabled = false
            case .ended, .cancelled, .failed:
                outer?.panGestureRecognizer.isEnabled = true
            default:
                break
            }
        }
    }
}

extension View {
    /// The inner scroll area of a Taste page, held a little smaller than the
    /// space it's given: a margin at the sides and bottom that always swipes
    /// the page, so a long list never covers the whole screen.
    func nestedTasteScrollRegion() -> some View {
        padding(.horizontal, 6)
            .padding(.bottom, 28)
    }
}

/// Vertical, Reels/Shorts-style paging container: one full-screen page per
/// index, snapping via `LoopGuardedPaging` (standard one-page-per-swipe
/// paging -- see its own doc comment). A real swipe is tracked read-only, by
/// the paging commit and `onScrollPhaseChange` (for the dot rail + page-change
/// haptic); a dot tap/drag jumps via `ScrollViewReader.scrollTo(_:anchor:)`.
/// Nothing binds the scroll position to state, so nothing can pull a swipe
/// back to a stale page. The last page also gets an
/// explicit "back to top" button (see `body`'s bottom overlay) -- replaces
/// the wrap-around swipe-past-the-last-page transition this container used
/// to have, removed 2026-09-23 per user ask.
private struct TastePagerContainer<Content: View>: View {
    @Environment(\.tasteTheme) private var theme
    let count: Int
    /// Page index, plus the real top/bottom safe-area insets (status bar,
    /// tab bar) for that page to apply *itself* -- deliberately not applied
    /// by this container from the outside (see the `body` note on why that
    /// broke full-bleed backgrounds like the pages' grain gradient).
    let content: (Int, CGFloat, CGFloat) -> Content

    @State private var currentPage: Int = 0

    init(count: Int, @ViewBuilder content: @escaping (Int, CGFloat, CGFloat) -> Content) {
        self.count = count
        self.content = content
    }

    var body: some View {
        // Measure-then-ignore: an outer `GeometryReader` that does *not*
        // ignore safe area exists purely to read `probeGeo.safeAreaInsets`
        // correctly -- including the tab bar's reserved height when this is
        // embedded in `MainTabView`, which is real, automatic SwiftUI
        // safe-area propagation, not something bespoke. The *inner*
        // `GeometryReader` carries the actual `.ignoresSafeArea()` (see its
        // own note for why that specific placement is load-bearing for the
        // paging math) and uses the probe's insets to pad every page
        // manually instead of guessing. Two failed simpler attempts before
        // this one: a full `.ignoresSafeArea()` alone let the first page
        // render underneath the tab bar (it escapes *every* ambient
        // safe-area context, not just the device notch this container
        // wants to bleed under); reading insets from `UIWindow` directly
        // (instead of this probe) got the device's physical home-indicator
        // inset but had no idea a tab bar was reserving additional space on
        // top of it.
        GeometryReader { probeGeo in
            let topInset = probeGeo.safeAreaInsets.top
            let bottomInset = probeGeo.safeAreaInsets.bottom

            // `.ignoresSafeArea()` on this reader (not just its background)
            // is load-bearing, confirmed live: a plain `GeometryReader`
            // reports its *safe-area-excluded* size, but
            // `.scrollTargetBehavior(.paging)` snaps against the view's
            // *full* bounds regardless -- a small, constant per-page gap
            // between "declared page height" and "actual snap distance"
            // that compounds linearly with page index. Landing on a page
            // several swipes in came up short of its own top, with the
            // next page's edge already bleeding in at the bottom.
            GeometryReader { outerGeo in
                ScrollViewReader { proxy in
                    ScrollView(.vertical) {
                        VStack(spacing: 0) {
                            ForEach(0..<count, id: \.self) { i in
                                content(i, topInset, bottomInset)
                                    .frame(width: outerGeo.size.width, height: outerGeo.size.height)
                                    .clipped()
                                    .id(i)
                            }
                        }
                        .scrollTargetLayout()
                        .background {
                            // Must live *inside* the ScrollView's own
                            // scrollable content, not as a `.background{}`
                            // on the `ScrollView` itself -- that would place
                            // it as a *sibling* of the real `UIScrollView`,
                            // not a descendant, so walking `superview` from
                            // there would climb past it and never find it
                            // (confirmed live). See `PagerScrollViewFinder`'s
                            // own doc comment for what it's for.
                            PagerScrollViewFinder()
                        }
                    }
                    // 2026-10-17: no `.scrollPosition(id:)` binding any more. Its getter
                    // returned `currentPage`, which only catches up with a swipe after
                    // the async `onCommit` below -- so any re-render in between (covers
                    // and reveal animations loading, i.e. constantly on first launch)
                    // had SwiftUI reconcile the scroll back to the stale page: the
                    // reported "snaps back". `currentPage` is now read-only with
                    // respect to the scroll: set by the commit (dots + haptic as the
                    // page turns) and re-derived from the real offset once scrolling
                    // goes idle. Moves go through `jump(to:proxy:)` only.
                    .scrollTargetBehavior(LoopGuardedPaging(onCommit: { page in
                        currentPage = page
                    }))
                    .onScrollPhaseChange { _, phase, context in
                        guard phase == .idle else { return }
                        let height = context.geometry.containerSize.height
                        guard height > 0, count > 0 else { return }
                        let y = context.geometry.contentOffset.y + context.geometry.contentInsets.top
                        let page = min(max(Int((y / height).rounded()), 0), count - 1)
                        if page != currentPage { currentPage = page }
                    }
                    .scrollIndicators(.hidden)
                    .scrollBounceBehavior(.basedOnSize, axes: .vertical)
                    .background(Color.sjCream.ignoresSafeArea())
                    .overlay(alignment: .trailing) {
                        if count > 1 {
                            PageIndicatorDots(count: count, current: currentPage) { target in
                                jump(to: target, proxy: proxy)
                            }
                            .padding(.trailing, 6)
                        }
                    }
                    // Replaces the old wrap-around loop transition's "back to page 0"
                    // affordance -- swiping past the last page used to trigger that
                    // automatically; now it just stops (plain paging), and this button
                    // (shown only on the last page) is the explicit way back to the top.
                    .overlay(alignment: .bottom) {
                        if count > 1, currentPage == count - 1 {
                            Button {
                                Haptics.light()
                                jump(to: 0, proxy: proxy)
                            } label: {
                                HStack(spacing: 6) {
                                    Image("icon-arrow-up")
                                        .renderingMode(.template)
                                        .resizable().scaledToFit()
                                        .frame(width: 11, height: 11)
                                    Text("Back to Top")
                                        .font(.jakarta(13, weight: .bold))
                                }
                                .foregroundStyle(theme.ink)
                                .padding(.horizontal, 16)
                                .padding(.vertical, 10)
                                .background {
                                    Capsule()
                                        .fill(Color.clear)
                                        .glassEffect(.regular, in: Capsule())
                                }
                            }
                            .buttonStyle(.plain)
                            .padding(.bottom, 24 + bottomInset)
                            .transition(.opacity)
                        }
                    }
                    .animation(.easeOut(duration: 0.2), value: currentPage == count - 1)
                    .onChange(of: currentPage) { old, new in
                        guard old != new else { return }
                        Haptics.light()
                    }
                }
            }
            .ignoresSafeArea()
        }
    }

    /// Dot-rail tap/scrub, and the last page's "back to top" button -- a
    /// real swipe no longer routes through here at all; `LoopGuardedPaging`
    /// reports its resolved page directly to native scroll physics instead
    /// (see its own doc comment for the long history of why). Neither of
    /// this function's callers have live drag velocity to continue out of,
    /// so starting this glide from rest is correct here in a way it stopped
    /// being for a real swipe.
    ///
    /// (The `.scrollPosition(id:)` binding whose write ordering this used to
    /// work around is gone -- see the note at `.scrollTargetBehavior` -- so
    /// `currentPage` here only drives the dot rail.)
    private func jump(to target: Int, proxy: ScrollViewProxy) {
        withAnimation(.easeInOut(duration: 0.4)) {
            currentPage = target
            proxy.scrollTo(target, anchor: .top)
        }
    }
}

/// Trailing vertical dot rail -- current page reads as a taller capsule.
/// A single `DragGesture(minimumDistance: 0)` over the whole rail handles
/// both a tap (fires once, at the touch-down location) and a press-and-drag
/// scrub (maps the finger's position along the rail to a page index
/// continuously, jumping as it changes) -- the quick way to cross many
/// sections at once instead of swiping through each one.
private struct PageIndicatorDots: View {
    @Environment(\.tasteTheme) private var theme
    let count: Int
    let current: Int
    let onSelect: (Int) -> Void

    @State private var isDragging = false

    private let dotHeight: CGFloat = 16
    private let dotSpacing: CGFloat = 4
    private var totalHeight: CGFloat { CGFloat(count) * dotHeight + CGFloat(max(0, count - 1)) * dotSpacing }

    var body: some View {
        GeometryReader { geo in
            VStack(spacing: dotSpacing) {
                ForEach(0..<count, id: \.self) { i in
                    let isActive = i == current
                    Capsule()
                        .fill(isActive ? theme.accent : theme.muted.opacity(0.28))
                        .frame(width: isActive ? (isDragging ? 6 : 4) : 3, height: isActive ? 14 : 5)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { value in
                        isDragging = true
                        let ratio = min(max(value.location.y / geo.size.height, 0), 1)
                        let index = min(count - 1, max(0, Int(ratio * CGFloat(count))))
                        if index != current { onSelect(index) }
                    }
                    .onEnded { _ in isDragging = false }
            )
        }
        .frame(width: 24, height: totalHeight)
        .animation(.easeOut(duration: 0.2), value: current)
        .animation(.easeOut(duration: 0.15), value: isDragging)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(String(localized: "Section"))
        .accessibilityValue(String(format: String(localized: "%1$d of %2$d"), current + 1, count))
        .accessibilityAdjustableAction { direction in
            switch direction {
            case .increment: onSelect(min(count - 1, current + 1))
            case .decrement: onSelect(max(0, current - 1))
            @unknown default: break
            }
        }
    }
}

/// Shared full-page chrome: numbered title + optional lead sentence pinned
/// near the top, content filling the rest of the screen directly (no boxed
/// card) -- a plain white "surface" card here was reading as a small,
/// centered card floating on a mostly-empty screen rather than a native
/// full-bleed page, live feedback after the first full-screen pass. Content
/// now sits straight on the page's own cream canvas -- the same layering
/// every other screen in this app already uses (colorful content directly
/// on `sjCream`, not everything boxed in a white card) -- and fills the
/// full remaining height instead of being centered inside dead space.
private struct TastePageChrome<Content: View>: View {
    @Environment(\.tasteTheme) private var theme
    let no: String
    let title: String
    var lead: String? = nil
    var topInset: CGFloat = 0
    var bottomInset: CGFloat = 0
    /// Covers this section's share card shows (see `TasteShareBox.covers`).
    var shareCovers: [URL] = []
    @ViewBuilder var content: Content

    /// Boxed so `.sheet(item:)` has the `Identifiable` it needs -- a fresh
    /// box (and so a fresh `SharePreviewSheet`) each tap, rather than one
    /// long-lived optional view reused across taps.
    @State private var pendingShare: TasteShareBox?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top, spacing: 8) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(no)
                        .font(.jakarta(11, weight: .black))
                        .monospacedDigit()
                        .foregroundStyle(theme.ink.opacity(0.55))
                    Text(title)
                        .font(.jakarta(23, weight: .black))
                        .foregroundStyle(theme.ink)
                }
                Spacer(minLength: 8)
                TasteShareButton {
                    Haptics.light()
                    pendingShare = TasteShareBox(view: AnyView(TasteShareCard(no: no, title: title) { content }
                        .environment(\.tasteTheme, theme)), covers: shareCovers)
                }
            }
            if let lead {
                Text(lead)
                    .font(.jakarta(13.5))
                    .foregroundStyle(theme.ink.opacity(0.72))
                    .padding(.top, 6)
                    .fixedSize(horizontal: false, vertical: true)
            }
            RevealSection {
                VStack(alignment: .leading, spacing: 0) { content }
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            }
            .frame(maxHeight: .infinity)
        }
        .padding(.horizontal, 24)
        .padding(.top, 28 + topInset)
        .padding(.bottom, 36 + bottomInset)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .sheet(item: $pendingShare) { box in
            SharePreviewSheet(covers: box.covers, fullScreen: { box.view })
        }
    }
}

/// Boxes an `AnyView` share card so it can be handed to `.sheet(item:)`,
/// which needs `Identifiable` -- used by both `TastePageChrome` (every
/// numbered section) and the hero page's own share button.
private struct TasteShareBox: Identifiable {
    let id = UUID()
    let view: AnyView
    /// Covers the card shows, loaded before it's drawn.
    var covers: [URL] = []
}

/// Top-right share button, same visual language as the hero page's existing
/// Refresh pill (translucent surface, blue hairline) -- one shared button
/// so every section's share affordance looks identical.
private struct TasteShareButton: View {
    @Environment(\.tasteTheme) private var theme
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image("icon-share")
                .renderingMode(.template)
                .resizable().scaledToFit()
                .frame(width: 14, height: 14)
                .foregroundStyle(theme.ink)
                .frame(width: 36, height: 36)
                .background {
                    Circle()
                        .fill(Color.clear)
                        .glassEffect(.regular, in: Circle())
                }
        }
        .buttonStyle(.plain)
    }
}

/// The Taste share card's frame, shared with the layouts that size
/// themselves to it (e.g. the #1 album grid).
enum TasteShareLayout {
    /// 9:16, laid out at 360×640 pt and exported at 1080×1920 px.
    static let width: CGFloat = 360
    static let height: CGFloat = 640
    static let sideInset: CGFloat = 24
    static var contentWidth: CGFloat { width - sideInset * 2 }
    /// Kept clear for Instagram's own Story chrome: the progress bar and
    /// profile row at the top, the reply bar at the bottom (~190 / ~180 px
    /// of 1920).
    static let topSafe: CGFloat = 64
    static let bottomSafe: CGFloat = 60
}

/// Branded full-screen Story for any Taste-tab section -- user ask: "make
/// each section shareable"; full screen instead of a sticker since
/// 2026-11-06 (see `SharePreviewSheet.init(fullScreen:)`). Wraps the
/// section's own content on the page's grain gradient.
///
/// Every section's share layout has to fit this one frame whole: nothing
/// scrolls or swipes in a picture, so pages whose live view does (taste
/// map, #1 album ring, standings, scene + canon) switch to a compact layout
/// under `isTasteShareSnapshot`. The content area is bounded by the card's
/// fixed size -- an `ImageRenderer` proposes an unbounded height otherwise,
/// and the internally-scrolling sections would grow to their full length.
private struct TasteShareCard<Content: View>: View {
    @Environment(\.tasteTheme) private var theme
    let no: String
    let title: String
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 7) {
                Image("logo-flower")
                    .resizable().scaledToFit()
                    .frame(width: 17, height: 17)
                Image("logo-text")
                    .resizable()
                    .renderingMode(.template)
                    .scaledToFit()
                    .frame(height: 10)
                    .foregroundStyle(theme.ink.opacity(0.6))
            }
            .padding(.bottom, no.isEmpty ? 14 : 20)
            if !no.isEmpty {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(no)
                        .font(.jakarta(12, weight: .black))
                        .monospacedDigit()
                        .foregroundStyle(theme.ink.opacity(0.55))
                    // `.fixedSize` so a long title wraps instead of
                    // truncating ("Where your music comes…").
                    Text(title)
                        .font(.jakarta(22, weight: .black))
                        .foregroundStyle(theme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.bottom, 14)
            }
            content
                .environment(\.isTasteShareSnapshot, true)
                .frame(width: TasteShareLayout.contentWidth)
                .frame(maxHeight: .infinity, alignment: .top)
                .clipped()
        }
        .padding(.horizontal, TasteShareLayout.sideInset)
        .padding(.top, TasteShareLayout.topSafe)
        .padding(.bottom, TasteShareLayout.bottomSafe)
        .frame(width: TasteShareLayout.width, height: TasteShareLayout.height, alignment: .topLeading)
        // The page's own grain gradient, in the mode the content's colors
        // were resolved for (ImageRenderer has no trait of its own).
        .background {
            TasteGrainBackground(palette: theme.palette, page: 0)
                .environment(\.colorScheme, theme.dark ? .dark : .light)
        }
    }
}

/// The "Where your music comes from" page's content -- scene breakdown (when
/// present) plus canon reach, merged into one page and wrapped in its own
/// `ScrollView` since the combined height can exceed one screen (see the
/// `.scene` case in `page(_:no:...)`). A dedicated `View` type, not inline
/// content, specifically so it can read `isTasteShareSnapshot` itself: that
/// environment value is set by `TasteShareCard` at the exact point this
/// content is re-embedded for the share sheet, and only a distinct view type
/// gets re-evaluated (and so re-reads the environment) at each embed site --
/// inline content built once inside `TasteReportView.page()` would resolve
/// its branch a single time, in the live page's context, and that same
/// resolved value would be reused verbatim in the share card too.
private struct SceneCanonContent: View {
    @Environment(\.tasteTheme) private var theme
    let sceneShares: [(label: String, share: Double, color: Color)]
    /// Country mix (web's 2026-09-26 replacement for the scene bar); the
    /// scene bar stays as the fallback for a report cached before v12.
    let countries: TasteCountryMix?
    let prestigeShare: Double?
    var onShowRatings: ((TasteDrillBucket) -> Void)? = nil

    /// See `StandingsList`'s matching property for why: a `ScrollView`
    /// renders blank when snapshotted by `ImageRenderer` outside a window,
    /// confirmed with an isolated repro. Swapped for a plain `VStack` (still
    /// bounded by the parent's fixed-height `.clipped()` frame) when sharing.
    @Environment(\.isTasteShareSnapshot) private var isTasteShareSnapshot

    var body: some View {
        Group {
            if isTasteShareSnapshot {
                shareRows
            } else {
                ScrollView(.vertical) {
                    rows.background { NestedScrollIsolator() }
                }
                .scrollIndicators(.hidden)
                .scrollBounceBehavior(.basedOnSize, axes: .vertical)
                .nestedTasteScrollRegion()
            }
        }
        .frame(maxHeight: .infinity)
    }

    private var rows: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let countries, countries.total > 0 {
                CountryMixView(data: countries, onShowRatings: onShowRatings)
                Divider().padding(.vertical, 24)
            } else if !sceneShares.isEmpty {
                sceneBreakdown
                Divider().padding(.vertical, 24)
            }
            Text(String(localized: "Canon reach"))
                .font(.jakarta(11, weight: .bold))
                .kerning(0.4)
                .textCase(.uppercase)
                .foregroundStyle(theme.muted.opacity(0.7))
                .padding(.bottom, 16)
            canonGauge
                .frame(maxWidth: .infinity)
        }
    }

    /// The share card's version: same two halves, but canon reach is a small
    /// gauge with its sentence beside it, so the whole page fits the 9:16
    /// card instead of running past its bottom (the live page scrolls).
    private var shareRows: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let countries, countries.total > 0 {
                CountryMixView(data: countries)
                Divider().padding(.vertical, 20)
            } else if !sceneShares.isEmpty {
                sceneBreakdown
                Divider().padding(.vertical, 20)
            }
            Text(String(localized: "Canon reach"))
                .font(.jakarta(11, weight: .bold))
                .kerning(0.4)
                .textCase(.uppercase)
                .foregroundStyle(theme.muted.opacity(0.7))
                .padding(.bottom, 14)
            HStack(spacing: 16) {
                CanonRadialGauge(pct: prestigeShare ?? 0, label: String(localized: "in the canon"), size: 116)
                Text(String(format: String(localized: "%d%% of what you rate sits in the curated canon; the rest is your own discovery."),
                            Int(((prestigeShare ?? 0) * 100).rounded())))
                    .font(.jakarta(13))
                    .foregroundStyle(theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var sceneBreakdown: some View {
        VStack(alignment: .leading, spacing: 0) {
            StackedBarView(segments: sceneShares.map { (share: $0.share, color: $0.color) })
                .padding(.top, 12)
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(sceneShares.enumerated()), id: \.offset) { _, s in
                    HStack(spacing: 6) {
                        Circle().fill(s.color).frame(width: 10, height: 10)
                        Text(s.label)
                            .font(.jakarta(12, weight: .semibold))
                            .foregroundStyle(theme.ink)
                        Text("\(Int((s.share * 100).rounded()))%")
                            .font(.jakarta(12))
                            .monospacedDigit()
                            .foregroundStyle(theme.muted)
                    }
                }
            }
            .padding(.top, 10)
        }
    }

    private var canonGauge: some View {
        VStack(spacing: 24) {
            CanonRadialGauge(pct: prestigeShare ?? 0, label: String(localized: "in the canon"))
            Text(String(format: String(localized: "%d%% of what you rate sits in the curated canon; the rest is your own discovery."),
                        Int(((prestigeShare ?? 0) * 100).rounded())))
                .font(.jakarta(15))
                .foregroundStyle(theme.muted)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 300)
        }
        .frame(maxWidth: .infinity)
    }
}

/// Vertical list of every genre's you-vs-community comparison, shown all at
/// once inside its own scroll region -- user ask: "remove the horizontal
/// swipe and display everything at once." Was a horizontally-paged
/// one-card-at-a-time carousel (see git history), built specifically to
/// avoid a long vertical list running past the screen on a full-height
/// page; that's solved here by capping this list's own height instead of
/// avoiding vertical layout altogether -- a nested `ScrollView(.vertical)`
/// inside the pager's own vertical `ScrollView` coordinates through the
/// standard same-axis nested-scroll behavior (the inner list scrolls until
/// it can't, then the pager's own vertical swipe takes over), unlike the
/// orthogonal horizontal-vs-vertical gesture conflict a sideways carousel
/// had to dodge.
private struct StandingsList: View {
    @Environment(\.tasteTheme) private var theme
    let standings: [TasteProfileResponse.GenreStandingRow]

    /// `ImageRenderer` (used to snapshot this content for Instagram sharing)
    /// never attaches its source view to a real window -- and a `ScrollView`
    /// backed by `UIScrollView` renders as entirely blank when snapshotted
    /// that way (confirmed with an isolated repro: identical row content,
    /// same fixed-height frame, only the `ScrollView` wrapper differed --
    /// live view rendered correctly, the exported image was blank). Live
    /// scrolling has no meaning in a static export anyway, so the snapshot
    /// path swaps in a plain `VStack` (still bounded by the parent's fixed
    /// height + `.clipped()`) instead of trying to work around the
    /// limitation. See the same fix on `TasteMapView` and `SceneCanonContent`.
    @Environment(\.isTasteShareSnapshot) private var isTasteShareSnapshot

    var body: some View {
        if isTasteShareSnapshot { shareTable } else { liveList }
    }

    private var liveList: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 14) {
                Spacer()
                HStack(spacing: 5) {
                    Circle().fill(theme.accent).frame(width: 11, height: 11)
                    Text("You").font(.jakarta(13)).foregroundStyle(theme.muted)
                }
                HStack(spacing: 5) {
                    Circle().fill(theme.muted.opacity(0.5)).frame(width: 11, height: 11)
                    Text("Community").font(.jakarta(13)).foregroundStyle(theme.muted)
                }
            }
            DumbbellAxisView()

            Group {
                if isTasteShareSnapshot {
                    cardStack
                } else {
                    ScrollView(.vertical) {
                        cardStack.background { NestedScrollIsolator() }
                    }
                    .scrollIndicators(.hidden)
                    .scrollBounceBehavior(.basedOnSize, axes: .vertical)
                    .nestedTasteScrollRegion()
                }
            }
            .frame(maxHeight: .infinity)
        }
    }

    private var cardStack: some View {
        VStack(spacing: 12) {
            ForEach(Array(standings.enumerated()), id: \.offset) { _, s in
                card(s)
            }
        }
    }

    // ── Share card ──
    // The live list scrolls (a card per world); the share card has to show
    // every world at once (one per world, at most ~10), so it's a table: one
    // line per world -- name, dumbbell, gap -- under a shared 1–5 axis.

    private static let shareNameWidth: CGFloat = 88
    private static let shareGapWidth: CGFloat = 40
    private static let shareMaxRows = 10

    private var shareTable: some View {
        let rows = Array(standings.prefix(Self.shareMaxRows))
        let tight = rows.count > 7
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 14) {
                Spacer()
                HStack(spacing: 5) {
                    Circle().fill(theme.accent).frame(width: 9, height: 9)
                    Text("You").font(.jakarta(11.5)).foregroundStyle(theme.muted)
                }
                HStack(spacing: 5) {
                    Circle().fill(theme.muted.opacity(0.5)).frame(width: 9, height: 9)
                    Text("Community").font(.jakarta(11.5)).foregroundStyle(theme.muted)
                }
            }
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Color.clear.frame(width: Self.shareNameWidth, height: 1)
                    DumbbellAxisView()
                    Color.clear.frame(width: Self.shareGapWidth, height: 1)
                }
                .padding(.bottom, 4)
                ForEach(Array(rows.enumerated()), id: \.offset) { i, s in
                    if i > 0 { Rectangle().fill(theme.line).frame(height: 1) }
                    shareRow(s).padding(.vertical, tight ? 5 : 9)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(theme.card)
            .clipShape(RoundedRectangle(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16).stroke(theme.cardStroke, lineWidth: 1))
            if standings.count > rows.count {
                Text(String(format: String(localized: "+%d more"), standings.count - rows.count))
                    .font(.jakarta(11.5, weight: .semibold))
                    .foregroundStyle(theme.muted)
            }
        }
    }

    private func shareRow(_ s: TasteProfileResponse.GenreStandingRow) -> some View {
        let diff = s.userAvg - s.communityAvg
        return HStack(spacing: 8) {
            Text(s.genre)
                .font(.jakarta(12.5, weight: .semibold))
                .foregroundStyle(theme.ink)
                .lineLimit(2)
                .minimumScaleFactor(0.85)
                .frame(width: Self.shareNameWidth, alignment: .leading)
            DumbbellView(user: s.userAvg, community: s.communityAvg)
            Text("\(diff >= 0 ? "+" : "−")\(String(format: "%.2f", abs(diff)))")
                .font(.jakarta(12, weight: .bold))
                .monospacedDigit()
                .foregroundStyle(diff >= 0 ? theme.accent : theme.muted)
                .frame(width: Self.shareGapWidth, alignment: .trailing)
        }
    }

    @ViewBuilder
    private func card(_ s: TasteProfileResponse.GenreStandingRow) -> some View {
        let diff = s.userAvg - s.communityAvg
        VStack(alignment: .leading, spacing: 14) {
            Text(s.genre)
                .font(.jakarta(22, weight: .black))
                .foregroundStyle(theme.ink)
            HStack(spacing: 4) {
                Image(diff >= 0 ? "icon-arrow-up" : "icon-arrow-down")
                    .renderingMode(.template)
                    .resizable().scaledToFit()
                    .frame(width: 11, height: 11)
                Text("\(String(format: "%.2f", abs(diff))) \(diff >= 0 ? String(localized: "above average") : String(localized: "below average"))")
                    .font(.jakarta(14, weight: .semibold))
            }
            .foregroundStyle(diff >= 0 ? theme.accent : theme.muted)
            DumbbellView(user: s.userAvg, community: s.communityAvg)
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 18)
        .background(theme.card)
        .clipShape(RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(theme.cardStroke, lineWidth: 1))
        .padding(.horizontal, 2)
    }
}

// MARK: - Chart primitives

/// Single-hue column chart with a peak label, hairline baseline, x labels,
/// and an optional mean marker — port of web's ColumnChart.
private struct ColumnChartView: View {
    @Environment(\.tasteTheme) private var theme
    let bins: [Int]
    let xLabels: [String?]
    let peakIndex: Int?
    let mean: (pos: Double, label: String)?

    private var maxCount: Int { max(1, bins.max() ?? 1) }

    var body: some View {
        VStack(spacing: 4) {
            ZStack(alignment: .topLeading) {
                VStack(spacing: 0) {
                    HStack(alignment: .bottom, spacing: 2) {
                        ForEach(Array(bins.enumerated()), id: \.offset) { i, count in
                            VStack(spacing: 2) {
                                if i == peakIndex && count > 0 {
                                    Text("\(count)")
                                        .font(.jakarta(10, weight: .semibold))
                                        .monospacedDigit()
                                        .foregroundStyle(theme.muted)
                                }
                                UnevenRoundedRectangle(topLeadingRadius: 4, topTrailingRadius: 4)
                                    .fill(theme.accent)
                                    .frame(height: count > 0 ? max(3, CGFloat(count) / CGFloat(maxCount) * 76) : 0)
                                    .frame(maxWidth: 24)
                            }
                            .frame(maxWidth: .infinity, alignment: .bottom)
                        }
                    }
                    .frame(height: 96, alignment: .bottom)
                    Rectangle().fill(theme.line).frame(height: 1)
                }
                if let mean {
                    GeometryReader { geo in
                        let x = geo.size.width * CGFloat(min(0.98, max(0.02, mean.pos)))
                        Rectangle()
                            .fill(theme.ink.opacity(0.35))
                            .frame(width: 1)
                            .position(x: x, y: geo.size.height / 2)
                        Text(mean.label)
                            .font(.jakarta(10, weight: .semibold))
                            .foregroundStyle(theme.muted)
                            .fixedSize()
                            .position(x: geo.size.width * CGFloat(min(0.9, max(0.1, mean.pos))), y: -8)
                    }
                }
            }
            .padding(.top, mean != nil ? 16 : 0)
            HStack(spacing: 2) {
                ForEach(Array(xLabels.enumerated()), id: \.offset) { _, label in
                    Text(label ?? " ")
                        .font(.jakarta(10))
                        .monospacedDigit()
                        .foregroundStyle(theme.muted.opacity(0.7))
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                        .frame(maxWidth: .infinity)
                }
            }
        }
        .padding(.top, 12)
    }
}

/// Part-to-whole stacked bar with 2pt gaps. Grows in from zero width when
/// scrolled into view -- port of web's `tr-grow` (`SceneBar`, 0.8s, 0.15s
/// delay), scaleX(0)→1 with a left transform-origin.
private struct StackedBarView: View {
    let segments: [(share: Double, color: Color)]

    @Environment(\.isTasteShareSnapshot) private var isTasteShareSnapshot
    @State private var grown = UIAccessibility.isReduceMotionEnabled

    var body: some View {
        GeometryReader { geo in
            let totalGap = CGFloat(max(0, segments.count - 1)) * 2
            let available = geo.size.width - totalGap
            HStack(spacing: 2) {
                ForEach(Array(segments.enumerated()), id: \.offset) { _, s in
                    RoundedRectangle(cornerRadius: 3)
                        .fill(s.color)
                        .frame(width: max(6, available * CGFloat(s.share)))
                }
            }
            .scaleEffect(x: (grown || isTasteShareSnapshot) ? 1 : 0, anchor: .leading)
            .animation(.easeOut(duration: 0.8).delay(0.15), value: grown)
        }
        .frame(height: 14)
        .onScrollVisibilityChange(threshold: 0.15) { visible in
            guard !grown, visible else { return }
            grown = true
        }
    }
}

/// You-vs-community dumbbell on a fixed 0.5–5.0 track. Tap to reveal a
/// tooltip pill with both exact values -- web's hover equivalent.
private struct DumbbellView: View {
    @Environment(\.tasteTheme) private var theme
    let user: Double
    let community: Double

    @State private var showTip = false

    private func pos(_ v: Double) -> CGFloat {
        CGFloat(min(0.98, max(0.02, (v - 0.5) / 4.5)))
    }

    var body: some View {
        GeometryReader { geo in
            let w = geo.size.width
            let u = pos(user) * w
            let c = pos(community) * w
            let mid = (u + c) / 2
            ZStack {
                Capsule().fill(theme.line.opacity(0.7))
                    .frame(height: 2)
                Rectangle().fill(theme.muted.opacity(0.4))
                    .frame(width: abs(u - c), height: 2)
                    .position(x: mid, y: geo.size.height / 2)
                Circle().fill(theme.muted.opacity(0.5))
                    .frame(width: 14, height: 14)
                    .overlay(Circle().stroke(theme.card, lineWidth: 2))
                    .position(x: c, y: geo.size.height / 2)
                Circle().fill(theme.accent)
                    .frame(width: 14, height: 14)
                    .overlay(Circle().stroke(theme.card, lineWidth: 2))
                    .position(x: u, y: geo.size.height / 2)
                if showTip {
                    BinTooltip(text: "\(String(localized: "You")) \(String(format: "%.2f", user)) · \(String(localized: "Community")) \(String(format: "%.2f", community))")
                        .position(x: min(max(mid, 44), w - 44), y: -14)
                }
            }
            .contentShape(Rectangle())
            .onTapGesture {
                Haptics.selection()
                showTip.toggle()
            }
        }
        .frame(height: 22)
    }
}

/// Small tick row (1–5) above the standings' dumbbell track -- shared axis
/// header, port of web's `DumbbellAxis`.
private struct DumbbellAxisView: View {
    @Environment(\.tasteTheme) private var theme
    private let ticks = [1, 2, 3, 4, 5]
    private func pos(_ v: Double) -> CGFloat { CGFloat(min(0.98, max(0.02, (v - 0.5) / 4.5))) }

    var body: some View {
        GeometryReader { geo in
            ForEach(ticks, id: \.self) { v in
                Text("\(v)")
                    .font(.jakarta(12))
                    .monospacedDigit()
                    .foregroundStyle(theme.muted.opacity(0.6))
                    .position(x: geo.size.width * pos(Double(v)), y: 8)
            }
        }
        .frame(height: 16)
    }
}

// MARK: - Taste report v2 primitives (2026-08-13 port of web's TasteCharts.tsx)

/// Ink-on-page tooltip pill -- port of web's `BinTooltip`. Callers position it
/// themselves via `.position()` inside a `GeometryReader`.
private struct BinTooltip: View {
    @Environment(\.tasteTheme) private var theme
    let text: String

    var body: some View {
        Text(text)
            .font(.jakarta(11, weight: .semibold))
            .foregroundStyle(theme.inverseInk)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(theme.ink.opacity(0.9))
            .clipShape(RoundedRectangle(cornerRadius: 6))
            .fixedSize()
            .allowsHitTesting(false)
    }
}

/// Tap-to-reveal gesture over `count` equal-width bins spanning `width` --
/// touch equivalent of web's pointer-hover `useBinHover`. Tapping a bin shows
/// its tooltip; tapping the same one again hides it; tapping a different one
/// switches to it.
///
/// Was a `DragGesture`-based press-and-drag-to-scrub (live preview while
/// dragging across bins). Even direction-gated -- `minimumDistance: 10` +
/// only updating `hover` once horizontal translation dominated vertical,
/// the same fix already proven on `HallOfFameView`'s ring -- it still
/// swallowed some intended page-swipes: that gating only controls what this
/// gesture's *callback* does, not whether the `DragGesture` itself engages
/// and competes for the touch in the first place, which happens the moment
/// total movement crosses `minimumDistance` regardless of direction.
/// Confirmed live still too unreliable ("swiping on top of the chart
/// doesn't recognize it as a swipe"). A `SpatialTapGesture` sidesteps the
/// whole class of conflict -- a tap has no press-and-move recognition phase
/// to race a pan/swipe gesture over in the first place, so every part of
/// these charts is reliably swipeable now, tap-to-reveal or not. Trade-off
/// confirmed with the user: no more live drag-across-bins preview, just
/// tap each bin individually.
private func binTapGesture(count: Int, width: CGFloat, hover: Binding<Int?>) -> some Gesture {
    SpatialTapGesture()
        .onEnded { value in
            guard count > 0, width > 0 else { return }
            let i = min(count - 1, max(0, Int((value.location.x / width) * CGFloat(count))))
            hover.wrappedValue = (hover.wrappedValue == i) ? nil : i
        }
}

/// Press-and-hold-then-drag scrub over the same bins -- brings back the live
/// drag-across-bins preview `binTapGesture` gave up (2026-09-25 user ask:
/// "this should work like the flower button... after a certain delay... they
/// should be able to drag and hover around"). Same mechanism and the same
/// constants as `FlowerPressDragRecognizer` (see its doc comment): a plain,
/// non-simultaneous `UILongPressGestureRecognizer`, so a touch that moves more
/// than `FlowerRateControl.allowableMovement` before
/// `FlowerRateControl.holdBeforeDrag` elapses fails this recognizer and the
/// pager's own pan takes the swipe -- the conflict the old `DragGesture`
/// scrub lost, since a drag gesture engages on movement in any direction.
/// Once it begins, it tracks freely until release; the last bin stays
/// shown afterwards, the same as a tap leaves it.
///
/// A normal-speed tap often lasts longer than the 0.06s hold, so this
/// recognizer handles most taps too, not `binTapGesture`. To keep "tap the
/// shown bin again to hide it" working, a press that started on the
/// already-shown bin and never left it hides the tooltip on release.
private struct BinScrubRecognizer: UIGestureRecognizerRepresentable {
    let count: Int
    let width: CGFloat
    @Binding var hover: Int?

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var hoverAtPress: Int?
        var startIndex: Int?
        var leftStartBin = false

        // Same as `FlowerPressDragRecognizer.Coordinator`: every non-pan
        // recognizer (the tap below included) waits for this one to resolve.
        // Pan is left to plain priority so a real swipe still reaches the pager.
        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer) -> Bool {
            !(otherGestureRecognizer is UIPanGestureRecognizer)
        }
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator {
        Coordinator()
    }

    func makeUIGestureRecognizer(context: Context) -> UILongPressGestureRecognizer {
        let recognizer = UILongPressGestureRecognizer()
        recognizer.minimumPressDuration = FlowerRateControl.holdBeforeDrag
        recognizer.allowableMovement = FlowerRateControl.allowableMovement
        recognizer.delegate = context.coordinator
        return recognizer
    }

    func handleUIGestureRecognizerAction(_ recognizer: UILongPressGestureRecognizer, context: Context) {
        guard count > 0, width > 0 else { return }
        let x = context.converter.location(in: .local).x
        let i = min(count - 1, max(0, Int((x / width) * CGFloat(count))))
        let c = context.coordinator
        switch recognizer.state {
        case .began:
            c.hoverAtPress = hover
            c.startIndex = i
            c.leftStartBin = false
            if hover != i { Haptics.selection() }
            hover = i
        case .changed:
            if i != c.startIndex { c.leftStartBin = true }
            if hover != i {
                Haptics.selection()
                hover = i
            }
        case .ended:
            if !c.leftStartBin, c.hoverAtPress == c.startIndex { hover = nil }
        default:
            break
        }
    }
}

/// `1 ▓▓▓▓ 5 · label` gradient swatch stating the score ramp's scale --
/// reused by the score chart and the taste map's legend. Port of web's
/// `RampLegend`.
struct RampLegendView: View {
    @Environment(\.tasteTheme) private var theme
    let label: String
    var width: CGFloat = 56

    var body: some View {
        HStack(spacing: 6) {
            Text("1").font(.jakarta(10)).monospacedDigit().foregroundStyle(theme.muted)
            LinearGradient(
                colors: (1...5).map { theme.score(Double($0)) },
                startPoint: .leading, endPoint: .trailing
            )
            .frame(width: width, height: 6)
            .clipShape(Capsule())
            Text("5").font(.jakarta(10)).monospacedDigit().foregroundStyle(theme.muted)
            Text(label).font(.jakarta(10)).foregroundStyle(theme.muted)
        }
    }
}

/// Release-year histogram, redrawn (2026-08-27 web rebuild) as a grouped
/// diverging frequency chart: two bars per year -- how many of that year's
/// ratings landed above your overall average (accent) versus below it (a
/// warm red) -- plus a smoothed 5-year moving-average "pace" line over the
/// per-year total. Your average is stated in a chip above the plot instead
/// of a shaded band. Drag-scrub tooltip shows year · above▲ below▼. Port of
/// web's `YearChart` (TasteCharts.tsx).
private struct YearChartView: View {
    @Environment(\.tasteTheme) private var theme
    let years: [TasteProfileResponse.TasteCharts.YearBin]
    let avgScore: Double
    let aboveLabel: String
    let belowLabel: String
    let paceLabel: String
    let avgLabel: String
    var onShowRatings: ((TasteDrillBucket) -> Void)? = nil

    @Environment(\.isTasteShareSnapshot) private var isTasteShareSnapshot
    @State private var hover: Int? = nil

    private var totals: [Int] { years.map { $0.above + $0.below } }
    private var maxTotal: Int { max(1, totals.max() ?? 1) }
    private var tickEvery: Int { max(1, Int((Double(years.count) / 6).rounded(.up))) }

    private func barHeight(_ v: Int) -> CGFloat {
        v > 0 ? max(3, CGFloat(v) / CGFloat(maxTotal) * 76) : 0
    }

    /// Centred 5-year moving average of the per-year total -- the "pace" line.
    private var pace: [Double] {
        let w = 2
        return totals.indices.map { i in
            let lo = max(0, i - w), hi = min(totals.count - 1, i + w)
            let slice = totals[lo...hi]
            return slice.reduce(0.0) { $0 + Double($1) } / Double(slice.count)
        }
    }

    /// Matches web's `--tr-dn` (below-your-average bars): #D8433D light / #EF655D dark.
    fileprivate static let belowColor = Color(UIColor { trait in
        trait.userInterfaceStyle == .dark
            ? UIColor(red: 0.937, green: 0.396, blue: 0.365, alpha: 1)
            : UIColor(red: 0.847, green: 0.263, blue: 0.239, alpha: 1)
    })

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Spacer(minLength: 0)
                HStack(spacing: 5) {
                    Circle().fill(theme.ink.opacity(0.4)).frame(width: 6, height: 6)
                    Text(avgLabel).font(.jakarta(11, weight: .semibold)).foregroundStyle(theme.muted)
                    Text(String(format: "%.2f", avgScore)).font(.jakarta(11, weight: .semibold)).foregroundStyle(theme.ink)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(theme.card)
                .clipShape(Capsule())
                .overlay(Capsule().stroke(theme.line.opacity(0.7), lineWidth: 1))
            }
            GeometryReader { geo in
                ZStack(alignment: .topLeading) {
                    VStack(spacing: 0) {
                        HStack(alignment: .bottom, spacing: 2) {
                            ForEach(Array(years.enumerated()), id: \.offset) { i, y in
                                HStack(alignment: .bottom, spacing: 2) {
                                    RoundedRectangle(cornerRadius: 2)
                                        .fill(theme.accent)
                                        .frame(maxWidth: 11)
                                        .frame(height: barHeight(y.above))
                                        .opacity(hover == nil || hover == i ? 1 : 0.7)
                                    RoundedRectangle(cornerRadius: 2)
                                        .fill(theme.accentSoft)
                                        .frame(maxWidth: 11)
                                        .frame(height: barHeight(y.below))
                                        .opacity(hover == nil || hover == i ? 1 : 0.7)
                                }
                                .frame(maxWidth: .infinity, alignment: .bottom)
                                .background(hover == i ? theme.ink.opacity(0.05) : .clear)
                            }
                        }
                        .frame(height: 96, alignment: .bottom)
                        Rectangle().fill(theme.line).frame(height: 1)
                    }
                    if years.count > 1 {
                        PaceTrendPath(values: pace, maxValue: Double(maxTotal))
                            .stroke(theme.ink.opacity(0.45), style: StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
                            .frame(height: 96)
                    }
                    if let hover, years.indices.contains(hover) {
                        let y = years[hover]
                        BinTooltip(text: "\(y.year) · \(y.above)▲ \(y.below)▼")
                            .position(x: geo.size.width * (CGFloat(hover) + 0.5) / CGFloat(years.count), y: -14)
                    }
                }
                .contentShape(Rectangle())
                .simultaneousGesture(binTapGesture(count: years.count, width: geo.size.width, hover: $hover))
                .gesture(BinScrubRecognizer(count: years.count, width: geo.size.width, hover: $hover))
            }
            .frame(height: 96)
            .padding(.top, 16)
            HStack(spacing: 2) {
                ForEach(Array(years.enumerated()), id: \.offset) { i, y in
                    Text(i % tickEvery == 0 || i == years.count - 1 ? String(y.year) : "")
                        .font(.jakarta(9))
                        .monospacedDigit()
                        .foregroundStyle(theme.muted.opacity(0.7))
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                        .frame(maxWidth: .infinity)
                }
            }
            HStack(spacing: 12) {
                HStack(spacing: 6) {
                    RoundedRectangle(cornerRadius: 2).fill(theme.accent).frame(width: 10, height: 10)
                    Text(aboveLabel).font(.jakarta(11)).foregroundStyle(theme.muted)
                }
                HStack(spacing: 6) {
                    RoundedRectangle(cornerRadius: 2).fill(theme.accentSoft).frame(width: 10, height: 10)
                    Text(belowLabel).font(.jakarta(11)).foregroundStyle(theme.muted)
                }
                HStack(spacing: 6) {
                    Rectangle().fill(theme.ink.opacity(0.45)).frame(width: 16, height: 2)
                    Text(paceLabel).font(.jakarta(11)).foregroundStyle(theme.muted)
                }
            }
            .padding(.top, 4)
            if let hover, years.indices.contains(hover), let onShowRatings, !isTasteShareSnapshot,
               case let y = years[hover], y.above + y.below > 0 {
                TasteViewRatingsButton(count: y.above + y.below) {
                    onShowRatings(TasteDrillBucket(title: String(y.year), filter: .year(y.year)))
                }
                .padding(.top, 12)
            }
        }
        .padding(.top, 12)
    }
}

/// Smooth trend line through a per-index value series via monotone cubic
/// Hermite interpolation, normalized to the shape's own frame. Port of web's
/// `PaceTrendPath` usage of `monotonePath()`.
private struct PaceTrendPath: Shape {
    let values: [Double]
    let maxValue: Double

    func path(in rect: CGRect) -> Path {
        guard !values.isEmpty, maxValue > 0 else { return Path() }
        let n = values.count
        let points: [CGPoint] = values.enumerated().map { i, v in
            let xPct = (CGFloat(i) + 0.5) / CGFloat(n)
            let yPct = 1 - CGFloat(v / maxValue) * 0.94
            return CGPoint(x: xPct * rect.width, y: yPct * rect.height)
        }
        return monotonePath(points)
    }
}

/// Shape-preserving smooth path through `points` (x-ascending) via monotone
/// cubic Hermite interpolation (Fritsch–Carlson tangents) -- the curve never
/// overshoots the values it connects, so it eases onto a run of zero values
/// instead of dipping below or ringing. Port of web's `monotonePath()`
/// (TasteCharts.tsx).
private func monotonePath(_ points: [CGPoint]) -> Path {
    var path = Path()
    let n = points.count
    guard n > 0 else { return path }
    guard n > 1 else {
        path.move(to: points[0])
        return path
    }

    var h = [CGFloat](); var s = [CGFloat]()
    for i in 0..<(n - 1) {
        let dx = points[i + 1].x - points[i].x
        h.append(dx)
        s.append(dx == 0 ? 0 : (points[i + 1].y - points[i].y) / dx)
    }

    var t = [CGFloat](repeating: 0, count: n)
    t[0] = s[0]
    t[n - 1] = s[n - 2]
    for i in 1..<(n - 1) {
        if s[i - 1] * s[i] <= 0 {
            t[i] = 0
        } else {
            let w1 = 2 * h[i] + h[i - 1]
            let w2 = h[i] + 2 * h[i - 1]
            t[i] = (w1 + w2) / (w1 / s[i - 1] + w2 / s[i])
        }
    }

    path.move(to: points[0])
    for i in 0..<(n - 1) {
        let c1 = CGPoint(x: points[i].x + h[i] / 3, y: points[i].y + (t[i] * h[i]) / 3)
        let c2 = CGPoint(x: points[i + 1].x - h[i] / 3, y: points[i + 1].y - (t[i + 1] * h[i]) / 3)
        path.addCurve(to: points[i + 1], control1: c1, control2: c2)
    }
    return path
}

/// Half-star score bins, each bar colored by the OKLCh score ramp at its own
/// score (color restates the x-axis, never the sole encoding). Drag-scrub
/// tooltip shows score · count. Bars grow in, staggered, when scrolled into
/// view -- port of web's `tr-bar` (`ScoreChart`, 0.7s per bar, 35ms stagger).
/// Port of web's `ScoreChart`.
private struct ScoreRampChartView: View {
    @Environment(\.tasteTheme) private var theme
    let bins: [Int]
    let mean: (pos: Double, label: String)?
    let legend: String
    var onShowRatings: ((TasteDrillBucket) -> Void)? = nil

    @Environment(\.isTasteShareSnapshot) private var isTasteShareSnapshot
    @State private var hover: Int? = nil
    @State private var grown = UIAccessibility.isReduceMotionEnabled

    private var maxCount: Int { max(1, bins.max() ?? 1) }
    private var peakIndex: Int { bins.indices.max(by: { bins[$0] < bins[$1] }) ?? 0 }
    private func scoreAt(_ i: Int) -> Double { Double(i + 1) / 2 }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(spacing: 4) {
                GeometryReader { geo in
                    ZStack(alignment: .topLeading) {
                        VStack(spacing: 0) {
                            HStack(alignment: .bottom, spacing: 3) {
                                ForEach(Array(bins.enumerated()), id: \.offset) { i, count in
                                    VStack(spacing: 2) {
                                        if i == peakIndex, count > 0, hover == nil {
                                            Text("\(count)")
                                                .font(.jakarta(9, weight: .semibold))
                                                .monospacedDigit()
                                                .foregroundStyle(theme.muted)
                                        }
                                        UnevenRoundedRectangle(topLeadingRadius: 3, topTrailingRadius: 3)
                                            .fill(theme.score(scoreAt(i)).opacity(hover == nil || hover == i ? 1 : 0.8))
                                            .frame(height: count > 0 ? max(3, CGFloat(count) / CGFloat(maxCount) * 76) : 0)
                                            .frame(maxWidth: 24)
                                            .scaleEffect(y: (grown || isTasteShareSnapshot) ? 1 : 0, anchor: .bottom)
                                            .animation(.timingCurve(0.22, 0.61, 0.36, 1, duration: 0.7).delay(Double(i) * 0.035), value: grown)
                                    }
                                    .frame(maxWidth: .infinity, alignment: .bottom)
                                }
                            }
                            .frame(height: 88, alignment: .bottom)
                            .onScrollVisibilityChange(threshold: 0.15) { visible in
                                guard !grown, visible else { return }
                                grown = true
                            }
                            Rectangle().fill(theme.line).frame(height: 1)
                        }
                        if let mean {
                            let x = geo.size.width * CGFloat(min(0.98, max(0.02, mean.pos)))
                            Rectangle().fill(theme.ink.opacity(0.35)).frame(width: 1).position(x: x, y: 44)
                            Text(mean.label)
                                .font(.jakarta(10, weight: .semibold))
                                .foregroundStyle(theme.muted)
                                .fixedSize()
                                .position(x: geo.size.width * CGFloat(min(0.9, max(0.1, mean.pos))), y: -8)
                        }
                        if let hover, bins.indices.contains(hover) {
                            BinTooltip(text: "\(String(format: "%.1f", scoreAt(hover)))★ · \(bins[hover])")
                                .position(x: geo.size.width * (CGFloat(hover) + 0.5) / CGFloat(bins.count), y: -14)
                        }
                    }
                    .contentShape(Rectangle())
                    .simultaneousGesture(binTapGesture(count: bins.count, width: geo.size.width, hover: $hover))
                    .gesture(BinScrubRecognizer(count: bins.count, width: geo.size.width, hover: $hover))
                }
                .frame(height: 88)
                .padding(.top, mean != nil ? 16 : 0)
                HStack(spacing: 3) {
                    ForEach(bins.indices, id: \.self) { i in
                        Text(i % 2 == 1 ? String(format: "%g", scoreAt(i)) : "")
                            .font(.jakarta(10))
                            .monospacedDigit()
                            .foregroundStyle(theme.muted.opacity(0.7))
                            .frame(maxWidth: .infinity)
                    }
                }
            }
            .padding(.top, 12)
            RampLegendView(label: legend)
                .padding(.top, 10)
            if let hover, bins.indices.contains(hover), bins[hover] > 0, let onShowRatings, !isTasteShareSnapshot {
                TasteViewRatingsButton(count: bins[hover]) {
                    onShowRatings(TasteDrillBucket(title: "\(String(format: "%.1f", scoreAt(hover)))★", filter: .scoreBin(hover)))
                }
                .padding(.top, 12)
            }
        }
    }
}

/// Animated radial donut gauge -- track in a faint tint, arc in accent,
/// percentage + label centred. Port of web's `CanonGauge`.
private struct CanonRadialGauge: View {
    @Environment(\.tasteTheme) private var theme
    let pct: Double
    let label: String
    var size: CGFloat = 180

    @State private var animatedPct: Double = 0
    /// A share snapshot is drawn before `onAppear`'s animation runs, so it
    /// takes the final value directly (the ring used to export empty).
    @Environment(\.isTasteShareSnapshot) private var isTasteShareSnapshot

    var body: some View {
        let line = size * 13 / 180
        ZStack {
            Circle().stroke(theme.accent.opacity(0.12), lineWidth: line)
            Circle()
                .trim(from: 0, to: isTasteShareSnapshot ? min(1, max(0, pct)) : animatedPct)
                .stroke(theme.accent, style: StrokeStyle(lineWidth: line, lineCap: .round))
                .rotationEffect(.degrees(-90))
            VStack(spacing: 4) {
                Text("\(Int((pct * 100).rounded()))%")
                    .font(.jakarta(size * 34 / 180, weight: .black))
                    .monospacedDigit()
                    .foregroundStyle(theme.ink)
                Text(label)
                    .font(.jakarta(11, weight: .semibold))
                    .foregroundStyle(theme.muted)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 10)
            }
        }
        .frame(width: size, height: size)
        .onAppear {
            if UIAccessibility.isReduceMotionEnabled {
                animatedPct = min(1, max(0, pct))
            } else {
                withAnimation(.easeOut(duration: 1.0).delay(0.1)) {
                    animatedPct = min(1, max(0, pct))
                }
            }
        }
    }
}

/// Monthly rating counts; the peak month wears accent. Drag-scrub tooltip
/// shows month · count. Bars grow in, staggered, when scrolled into view --
/// port of web's `tr-bar` (`ActivitySpark`, 30ms stagger). Port of web's
/// `ActivitySpark`.
private struct ActivitySparkView: View {
    @Environment(\.tasteTheme) private var theme
    let timeline: [TasteProfileResponse.TasteCharts.TimelineEntry]
    let peakIndex: Int?
    let monthLabel: (String) -> String

    @Environment(\.isTasteShareSnapshot) private var isTasteShareSnapshot
    @State private var hover: Int? = nil
    @State private var grown = UIAccessibility.isReduceMotionEnabled

    private var maxCount: Int { max(1, timeline.map(\.count).max() ?? 1) }

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .topLeading) {
                HStack(alignment: .bottom, spacing: 2) {
                    ForEach(Array(timeline.enumerated()), id: \.offset) { i, m in
                        RoundedRectangle(cornerRadius: 2)
                            .fill(i == peakIndex ? theme.accent : (hover == i ? theme.accent.opacity(0.6) : theme.line))
                            .frame(height: max(3, CGFloat(m.count) / CGFloat(maxCount) * 52))
                            .frame(maxWidth: .infinity)
                            .scaleEffect(y: (grown || isTasteShareSnapshot) ? 1 : 0, anchor: .bottom)
                            .animation(.timingCurve(0.22, 0.61, 0.36, 1, duration: 0.7).delay(Double(i) * 0.03), value: grown)
                    }
                }
                .frame(height: 52, alignment: .bottom)
                .onScrollVisibilityChange(threshold: 0.15) { visible in
                    guard !grown, visible else { return }
                    grown = true
                }
                if let hover, timeline.indices.contains(hover) {
                    BinTooltip(text: "\(monthLabel(timeline[hover].month)) · \(timeline[hover].count)")
                        .position(x: geo.size.width * (CGFloat(hover) + 0.5) / CGFloat(timeline.count), y: -14)
                }
            }
            .contentShape(Rectangle())
            .simultaneousGesture(binTapGesture(count: timeline.count, width: geo.size.width, hover: $hover))
        }
        .frame(height: 52)
        .padding(.top, 4)
    }
}

/// Ease-out count-up via SwiftUI's native numeric content transition --
/// simpler and more idiomatic than reimplementing web's `requestAnimationFrame`
/// loop. Instant under Reduce Motion, matching web's `prefers-reduced-motion`.
///
/// Three of these fire at once on the hero page (`heroStat`), the very
/// first page shown when the Taste tab opens -- reported live as making the
/// *first* swipe of a session feel harder than every swipe after it, though
/// confirmed to be pure launch-time contention (the tab feels normal if you
/// wait a couple seconds before swiping), not anything in the swipe/paging
/// logic itself, which has no first-time-only branching anywhere. Shortened
/// from `0.9` to reduce how long these three animations compete with the
/// pager's own gesture/layout setup on that first render -- not a
/// guaranteed fix (there's likely other launch-time work, like image
/// decoding and the initial view-hierarchy compile, contributing too), just
/// the one concrete, scoped lever available without profiling in Instruments.
private struct CountUpText: View {
    let value: Int
    var duration: Double = 0.5

    @State private var shown: Int = 0

    var body: some View {
        Text("\(shown)")
            .contentTransition(.numericText(value: Double(shown)))
            .onAppear {
                if UIAccessibility.isReduceMotionEnabled {
                    shown = value
                } else {
                    withAnimation(.easeOut(duration: duration)) { shown = value }
                }
            }
    }
}

/// Scroll-triggered fade-up wrapper, firing once when ~15% visible -- port of
/// web's `IntersectionObserver`-based `Reveal`. Uses the native
/// `onScrollVisibilityChange` (iOS 18+; this project's deployment target is
/// pinned to iOS 26, so no availability gating is needed).
private struct RevealSection<Content: View>: View {
    @ViewBuilder var content: Content

    @State private var isVisible = false

    var body: some View {
        content
            .opacity(isVisible ? 1 : 0)
            .offset(y: isVisible ? 0 : 16)
            .onScrollVisibilityChange(threshold: 0.15) { visible in
                guard !isVisible, visible else { return }
                if UIAccessibility.isReduceMotionEnabled {
                    isVisible = true
                } else {
                    withAnimation(.easeOut(duration: 0.65)) { isVisible = true }
                }
            }
    }
}

/// Mobile port of web's rotating 3D "hall of fame" ring for albums tied at
/// the user's top score. Web spins a real CSS `perspective`/`rotateY` ring
/// where several covers are visible at once, tilted and dimmed by distance
/// from the front; this reproduces that same geometry natively with
/// `rotation3DEffect` + a manually computed arc position per card (SwiftUI
/// has no direct equivalent of "rotate a group, then counter-rotate each
/// child" the way nested CSS transforms do, so each card's angle is computed
/// directly as `(index - turn) * stepDegrees` instead). `turn` is continuous
/// (not integer-snapped) during an active drag for 1:1 finger tracking, then
/// eases to the nearest whole step on release -- same idea as web's
/// monotonic `turn` counter, which is also what makes wrapping past the last
/// album continue smoothly into the first rather than bouncing at an edge.
/// A single top album renders as one static, non-orbiting card, mirroring
/// web's `n === 1` branch.
private struct HallOfFameView: View {
    @Environment(\.tasteTheme) private var theme
    let albums: [TasteProfileResponse.TasteTopAlbum]
    let score: Double

    private var n: Int { albums.count }
    private let cover: CGFloat = 208
    private var stepDeg: Double { n > 0 ? 360.0 / Double(n) : 0 }
    // Radius so neighbouring covers don't collide -- same formula as web's,
    // just working in points instead of px and scaled to `cover`'s size.
    private var radius: CGFloat {
        guard n > 1 else { return 0 }
        return max(148, cover / 2 / CGFloat(tan(Double.pi / Double(n))) + 20)
    }
    // Was 70 -- small enough that an ordinary swipe (150-300pt on a phone)
    // hit the ±1 clamp below while the finger was still down: the whole
    // step-rotation completed instantly, un-animated, mid-drag, so by
    // release `turn` already sat exactly on the next integer and the
    // eased snap in the drag's release handler had zero distance left to
    // animate -- no duration set there could ever look smooth, because
    // there was nothing left for it to smooth. Raised so a normal swipe
    // stays in the live 1:1-tracked zone for most of its length, leaving
    // real distance for the release animation to actually glide over.
    // 260 → 150 (2026-09-28 user ask: "more sensitive and fast"); a short
    // swipe or flick now commits via `onEnded`'s threshold, so the ±1 clamp
    // no longer needs a long runway to feel responsive.
    private let dragPxPerStep: CGFloat = 150

    @State private var turn: Double = 0
    @State private var dragStartTurn: Double = 0
    @State private var isDragging = false
    @State private var autoRotateTask: Task<Void, Never>?
    @State private var floated = false

    /// `turn` folded onto `albums` and rounded to the nearest whole step --
    /// what the dots/meta/front-card-highlight all read as "current", even
    /// while `turn` itself is mid-drag and fractional.
    private var activeIndex: Int {
        guard n > 0 else { return 0 }
        let r = Int(turn.rounded())
        return ((r % n) + n) % n
    }
    private var front: TasteProfileResponse.TasteTopAlbum { albums[min(activeIndex, max(n - 1, 0))] }

    @Environment(\.isTasteShareSnapshot) private var isTasteShareSnapshot

    var body: some View {
        if isTasteShareSnapshot && n > 1 { shareGrid } else { live }
    }

    // ── Share card ──
    // The live ring shows one tied album at a time and swipes; a picture
    // can't, so the share card lays every tied album (at most 12) out as a
    // grid -- titles under the covers while they're big enough to read.

    private var shareGrid: some View {
        let cols = n <= 4 ? 2 : (n <= 9 ? 3 : 4)
        let spacing: CGFloat = cols == 2 ? 12 : 8
        let side = min(136, (TasteShareLayout.contentWidth - spacing * CGFloat(cols - 1)) / CGFloat(cols))
        // Plain stacks, not a LazyVGrid: lazy containers can come out blank
        // under ImageRenderer.
        let rows = stride(from: 0, to: n, by: cols).map { Array(albums[$0..<min($0 + cols, n)]) }
        return VStack(spacing: 14) {
            VStack(alignment: .leading, spacing: cols < 4 ? 10 : spacing) {
                ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                    HStack(alignment: .top, spacing: spacing) {
                        ForEach(row, id: \.id) { gridCell($0, side: side, cols: cols) }
                    }
                }
            }
            HStack(spacing: 8) {
                Text(String(format: "%.1f", score))
                    .font(.jakarta(14, weight: .black))
                    .foregroundStyle(theme.scoreNumber(score))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 3)
                    .background(theme.scoreFill(score))
                    .clipShape(RoundedRectangle(cornerRadius: 6))
                Text(String(format: String(localized: "%1$d albums tied at %2$@"), n, String(format: "%.1f", score)))
                    .font(.jakarta(12))
                    .foregroundStyle(theme.muted)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.top, 4)
    }

    /// One grid cover; titled while there are 3 or fewer per row.
    private func gridCell(_ album: TasteProfileResponse.TasteTopAlbum, side: CGFloat, cols: Int) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            coverArt(album, frontAmount: 0)
                .frame(width: side, height: side)
            if cols < 4 {
                Text(album.title)
                    .font(.jakarta(cols == 2 ? 12 : 10.5, weight: .bold))
                    .foregroundStyle(theme.ink)
                    .lineLimit(1)
            }
            if cols == 2 {
                Text(album.artist)
                    .font(.jakarta(11))
                    .foregroundStyle(theme.muted)
                    .lineLimit(1)
            }
        }
        .frame(width: side, alignment: .leading)
    }

    private var live: some View {
        VStack(spacing: 10) {
            Text("Your #1 Album")
                .font(.jakarta(10, weight: .black))
                .kerning(1)
                .textCase(.uppercase)
                .foregroundStyle(theme.accent.opacity(0.7))
                .frame(maxWidth: .infinity, alignment: .leading)
                // Raised on its own (offset, not layout) so the covers below
                // stay exactly where they were.
                .offset(y: -12)

            if n == 1 {
                coverArt(albums[0], frontAmount: 1)
                    .frame(width: cover, height: cover)
                    .offset(y: floated ? -7 : 0)
                    .onAppear {
                        guard !UIAccessibility.isReduceMotionEnabled else { return }
                        withAnimation(.easeInOut(duration: 2.75).repeatForever(autoreverses: true)) {
                            floated = true
                        }
                    }
            } else {
                ZStack {
                    ForEach(Array(albums.enumerated()), id: \.element.id) { i, album in
                        ringCard(album, index: i)
                    }
                }
                .frame(maxWidth: .infinity)
                .frame(height: cover + 24)
                .clipped()
                .contentShape(Rectangle())
                // UIKit pan that refuses to begin unless the swipe is mostly
                // horizontal (2026-09-28): the SwiftUI DragGesture this replaced
                // claimed vertical touches too, so the page couldn't scroll
                // when a swipe started over the covers.
                .gesture(HorizontalPanRecognizer(onChanged: dragChanged, onEnded: dragEnded))
                .onAppear { restartAutoRotate() }
                .onDisappear { autoRotateTask?.cancel() }
                .onChange(of: activeIndex) { old, new in
                    guard old != new else { return }
                    Haptics.light()
                }

                // Tappable, like web's dots (jump straight to that album) --
                // previously purely decorative here.
                HStack(spacing: 5) {
                    ForEach(albums.indices, id: \.self) { i in
                        Button {
                            goTo(i)
                        } label: {
                            Capsule()
                                .fill(i == activeIndex ? theme.accent : theme.muted.opacity(0.35))
                                .frame(width: i == activeIndex ? 16 : 6, height: 6)
                                .animation(.easeOut(duration: 0.25), value: activeIndex)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(albums[i].title)
                    }
                }

                Text(String(format: String(localized: "%1$d albums tied at %2$@"), n, String(format: "%.1f", score)))
                    .font(.jakarta(11))
                    .foregroundStyle(theme.muted)
            }

            // Front album's meta -- a single shared block below the ring/card
            // (not per-card) that swaps content as the front album changes,
            // same structure as web's.
            VStack(spacing: 2) {
                Text(front.title)
                    .font(.jakarta(14, weight: .bold))
                    .foregroundStyle(theme.ink)
                    .lineLimit(2)
                    .multilineTextAlignment(.center)
                Text(front.artist)
                    .font(.jakarta(12))
                    .foregroundStyle(theme.muted)
                    .lineLimit(1)
                Text(String(format: "%.1f", front.score))
                    .font(.jakarta(14, weight: .black))
                    .foregroundStyle(theme.scoreNumber(front.score))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 3)
                    .background(theme.scoreFill(front.score))
                    .clipShape(RoundedRectangle(cornerRadius: 6))
                    .padding(.top, 2)
            }
            .id(front.id)
            .transition(.opacity)
            .animation(.easeOut(duration: 0.25), value: front.id)
            .frame(maxWidth: 240)
            .padding(.top, n == 1 ? 10 : 2)
        }
    }

    /// One cover positioned on the ring: `theta` is its angle relative to
    /// the current front (`(index - turn) * stepDeg`), which drives both its
    /// arc position (`sin`) and its own facing tilt (`rotation3DEffect`) --
    /// together these read as a card mounted on a slowly spinning drum, the
    /// same illusion web's nested `rotateY`/`translateZ` transforms create.
    /// Depth (`cos`) drives scale/z-order *and* opacity/brightness/border
    /// falloff -- continuous functions of `depth`, not the discrete "is this
    /// the front card" boolean an earlier version used (that caused its own
    /// glitch: those properties snapping instantly at the transition's
    /// halfway point). Live feedback after that fix: the edge-on moment
    /// (`depth ≈ 0`, where `rotation3DEffect` alone already renders a card
    /// near zero-width) was *still* visible as a stray vertical line,
    /// because `frontAmount`'s old floor kept every off-front card at a
    /// minimum 22% opacity -- including right at its thinnest. `frontAmount`
    /// cubed pushes opacity to (imperceptibly close to) zero well before a
    /// card reaches edge-on, so only the current "spotlight" cover -- and
    /// whichever neighbor is actively swinging into or out of it -- are
    /// ever visibly on screen, matching the ask directly: the rest are
    /// effectively invisible, not just dimmed.
    @ViewBuilder
    private func ringCard(_ album: TasteProfileResponse.TasteTopAlbum, index: Int) -> some View {
        let theta = (Double(index) - turn) * stepDeg
        let rad = theta * .pi / 180
        let depth = cos(rad)                    // 1 at front, -1 at the far back -- continuous
        let xOffset = CGFloat(sin(rad)) * radius
        let frontAmount = max(0, depth)          // 0...1, continuous "how front-facing"
        let spotlight = frontAmount * frontAmount * frontAmount // steep falloff -- invisible well before edge-on
        let scale = 0.62 + 0.38 * ((depth + 1) / 2)
        let opacity = spotlight
        let dim = -(0.45 * (1 - spotlight))

        coverArt(album, frontAmount: spotlight)
            .frame(width: cover, height: cover)
            .rotation3DEffect(.degrees(theta), axis: (x: 0, y: 1, z: 0), perspective: 0.3)
            .scaleEffect(scale)
            .opacity(opacity)
            .brightness(dim)
            .offset(x: xOffset)
            .zIndex(depth)
    }

    /// Horizontal swipes only -- driven by `HorizontalPanRecognizer`, which
    /// never begins for a mostly-vertical swipe, so those always reach the
    /// Taste pager's vertical scroll instead of stalling on the covers.
    private func dragChanged(_ translationX: CGFloat) {
        if !isDragging {
            isDragging = true
            dragStartTurn = turn
            autoRotateTask?.cancel() // don't fight an active drag
        }
        // Continuous, not step-quantized -- tracks the finger 1:1. Clamped to
        // ±1 step from where the drag started so one swipe can only ever
        // advance a single album, no matter how far the finger travels
        // (unclamped, a long swipe spun through several covers at once).
        let raw = dragStartTurn - Double(translationX) / Double(dragPxPerStep)
        turn = min(dragStartTurn + 1, max(dragStartTurn - 1, raw))
    }

    private func dragEnded(_ predictedEndX: CGFloat) {
        guard isDragging else { return }
        isDragging = false
        // Commit to the next/previous album on a short drag (≥18% of a
        // step) or a quick flick (predicted end past half a step),
        // instead of only past the halfway point.
        let moved = turn - dragStartTurn
        let flick = -Double(predictedEndX) / Double(dragPxPerStep)
        let target: Double
        if abs(moved) >= 0.18 {
            target = dragStartTurn + (moved > 0 ? 1 : -1)
        } else if abs(flick) >= 0.5 {
            target = dragStartTurn + (flick > 0 ? 1 : -1)
        } else {
            target = dragStartTurn
        }
        withAnimation(.spring(response: 0.34, dampingFraction: 0.86)) {
            turn = target
        }
        restartAutoRotate()
    }

    /// Jump straight to album `i` (dot tap) by the shortest signed path, then
    /// restart the auto-rotate timer from zero -- otherwise a tap right
    /// before the next auto-tick could get immediately overridden, same
    /// reasoning as web's `resetKey`.
    private func goTo(_ i: Int) {
        guard albums.indices.contains(i), n > 0 else { return }
        let cur = activeIndex
        var d = ((i - cur) % n + n) % n
        if d > n / 2 { d -= n }
        withAnimation(.spring(response: 0.38, dampingFraction: 0.86)) {
            turn += Double(d)
        }
        restartAutoRotate()
    }

    private func restartAutoRotate() {
        autoRotateTask?.cancel()
        autoRotateTask = Task { await autoRotate() }
    }

    /// Auto-advances through the tied albums every 3.4s, same cadence as
    /// web's `HallOfFame` ring -- structured-concurrency equivalent of its
    /// `setInterval`, restarted (not just left running) on manual interaction
    /// via `restartAutoRotate()`, and stopped when the view disappears.
    /// Off under Reduce Motion, matching web's `usePrefersReducedMotion` gate.
    private func autoRotate() async {
        guard !UIAccessibility.isReduceMotionEnabled, n > 1 else { return }
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(3.4))
            guard !Task.isCancelled else { return }
            withAnimation(.easeInOut(duration: 0.6)) {
                turn += 1
            }
        }
    }

    /// `frontAmount` (0...1, continuous) replaces an earlier plain `isFront`
    /// boolean for the same reason as `ringCard`'s own switch to continuous
    /// values -- a hard on/off border and shadow here were popping in sync
    /// with that same discrete flip. The shadow was also toned down
    /// outright, not just made continuous: live feedback was that even its
    /// old *resting* value on back covers ("a grey border beneath the
    /// album cover") read as an unwanted border rather than a depth cue.
    @ViewBuilder
    private func coverArt(_ album: TasteProfileResponse.TasteTopAlbum, frontAmount: Double) -> some View {
        Group {
            if let s = album.coverUrl, let url = URL(string: s) {
                CachedImage(url: url) { theme.line }
                    .scaledToFill()
            } else {
                theme.line
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 14))
        .overlay(
            RoundedRectangle(cornerRadius: 14)
                .stroke(theme.accent.opacity(0.4 * frontAmount), lineWidth: 2)
        )
        .shadow(color: .black.opacity(0.04 + 0.10 * frontAmount), radius: 3 + 5 * frontAmount, y: 1 + 2 * frontAmount)
    }
}

private struct StatTileView<Content: View>: View {
    @Environment(\.tasteTheme) private var theme
    let value: String
    let label: String
    /// Explanation of what the stat means -- web's hover tooltip ported as a
    /// tap-to-reveal disclosure instead, since touch has no hover.
    var tip: String? = nil
    @ViewBuilder var content: Content

    @State private var showTip = false
    @Environment(\.isTasteShareSnapshot) private var isTasteShareSnapshot

    init(value: String, label: String, tip: String? = nil, @ViewBuilder content: () -> Content = { EmptyView() }) {
        self.value = value
        self.label = label
        self.tip = tip
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(value)
                    .font(.jakarta(28, weight: .black))
                    .foregroundStyle(theme.ink)
                if tip != nil, !isTasteShareSnapshot {
                    Spacer(minLength: 0)
                    Button {
                        Haptics.selection()
                        withAnimation(.easeOut(duration: 0.15)) { showTip.toggle() }
                    } label: {
                        Image(systemName: "info.circle")
                            .font(.system(size: 13))
                            .foregroundStyle(theme.muted.opacity(0.55))
                    }
                    .buttonStyle(.plain)
                }
            }
            Text(label)
                .font(.jakarta(12.5))
                .foregroundStyle(theme.muted)
            content
            if showTip, let tip {
                Text(tip)
                    .font(.jakarta(10.5))
                    .foregroundStyle(theme.muted)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 4)
                    .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 18)
        .padding(.vertical, 22)
        .background(theme.card)
        .clipShape(RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(theme.cardStroke, lineWidth: 1))
    }
}

/// Wrapping chip row (disliked genres).
private struct FlowChips: View {
    @Environment(\.tasteTheme) private var theme
    let items: [String]

    var body: some View {
        FlowLayout(spacing: 8) {
            ForEach(items, id: \.self) { item in
                Text(item)
                    .font(.jakarta(12.5))
                    .strikethrough(true, color: theme.muted.opacity(0.5))
                    .foregroundStyle(theme.muted)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(theme.line.opacity(0.5))
                    .clipShape(Capsule())
            }
        }
    }
}

/// Minimal left-aligned wrapping layout for chips.
private struct FlowLayout: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        var x: CGFloat = 0, y: CGFloat = 0, rowHeight: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0, x + size.width > width {
                x = 0
                y += rowHeight + spacing
                rowHeight = 0
            }
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
        return CGSize(width: width, height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, rowHeight: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > bounds.minX, x + size.width > bounds.maxX {
                x = bounds.minX
                y += rowHeight + spacing
                rowHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), proposal: .unspecified)
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}

// MARK: - Viz palette + scene labels

/// Fixed-order categorical palette, mirroring web's validated `--viz-1..5`
/// vars (separate light/dark steps; identity never rides on color alone —
/// every use is paired with a named legend or direct label).
enum TasteViz {
    private static let light: [UInt32] = [0x2A78D6, 0x1BAF7A, 0xEDA100, 0x008300, 0x4A3AA7]
    private static let dark:  [UInt32] = [0x3987E5, 0x199E70, 0xC98500, 0x008300, 0x9085E9]

    static func color(_ i: Int) -> Color {
        let slot = i % light.count
        return Color(UIColor { trait in
            let rgb = trait.userInterfaceStyle == .dark ? dark[slot] : light[slot]
            return UIColor(
                red: CGFloat((rgb >> 16) & 0xFF) / 255,
                green: CGFloat((rgb >> 8) & 0xFF) / 255,
                blue: CGFloat(rgb & 0xFF) / 255,
                alpha: 1
            )
        })
    }

    static func sceneLabel(_ scene: String?) -> String {
        switch scene {
        case "kr": String(localized: "Korean scene")
        case "jp": String(localized: "Japanese scene")
        case "west": String(localized: "Western scene")
        case "other": String(localized: "global scene")
        default: String(localized: "mixed scenes")
        }
    }

    /// Scenes keep fixed palette slots (color follows the entity, not rank).
    static func sceneShares(_ mix: TasteProfileResponse.TasteCharts.SceneMix?,
                            color: (Int) -> Color = TasteViz.color)
        -> [(label: String, share: Double, color: Color)] {
        guard let mix, mix.total > 0 else { return [] }
        let entries: [(String, Int, Int)] = [
            (String(localized: "Korean scene"), mix.counts.kr, 0),
            (String(localized: "Japanese scene"), mix.counts.jp, 1),
            (String(localized: "Western scene"), mix.counts.west, 2),
            (String(localized: "global scene"), mix.counts.other, 3),
        ]
        return entries
            .filter { $0.1 > 0 }
            .map { (label: $0.0, share: Double($0.1) / Double(mix.total), color: color($0.2)) }
    }
}

// MARK: - Lock screen

private struct TasteLockView: View {
    let ratingCount: Int
    var onGoToAdd: (() -> Void)? = nil
    private static let threshold = TasteViewModel.unlockThreshold

    var body: some View {
        ZStack {
            Color.sjCream.ignoresSafeArea()
            VStack(spacing: 0) {
                Spacer()

                Image("icon-lock")
                    .renderingMode(.template)
                    .resizable().scaledToFit()
                    .frame(width: 36, height: 36)
                    .foregroundStyle(Color.sjAmber)
                    .padding(.bottom, 24)

                Text(String(format: String(localized: "Rate %d more\nreleases to unlock Taste"), Self.threshold - ratingCount))
                    .font(.jakarta(24, weight: .bold))
                    .foregroundStyle(Color.sjInk)
                    .multilineTextAlignment(.center)
                    .padding(.bottom, 12)

                Text("We need enough ratings to surface\nmeaningful insights about your taste.")
                    .font(.jakarta(15))
                    .foregroundStyle(Color.sjMuted)
                    .multilineTextAlignment(.center)
                    .padding(.bottom, 40)

                // Progress bar
                VStack(spacing: 8) {
                    GeometryReader { geo in
                        ZStack(alignment: .leading) {
                            Capsule()
                                .fill(Color.sjAmber.opacity(0.12))
                                .frame(height: 6)
                            Capsule()
                                .fill(Color.sjAmber)
                                .frame(
                                    width: geo.size.width * CGFloat(ratingCount) / CGFloat(Self.threshold),
                                    height: 6
                                )
                        }
                    }
                    .frame(height: 6)
                    .padding(.horizontal, 48)

                    Text(String(format: String(localized: "%d of %d"), ratingCount, Self.threshold))
                        .font(.jakarta(13, weight: .semibold))
                        .foregroundStyle(Color.sjMuted)
                }

                if let onGoToAdd {
                    Button(action: {
                        Haptics.light()
                        onGoToAdd()
                    }) {
                        Text("Find releases to rate")
                            .font(.jakarta(14, weight: .semibold))
                            .foregroundStyle(Color.sjCream)
                            .frame(maxWidth: .infinity)
                            .frame(height: 44)
                            .background(Color.sjBlue)
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                    }
                    .buttonStyle(.plain)
                    .padding(.horizontal, 48)
                    .padding(.top, 20)
                }

                Spacer()

                // Teaser strip
                VStack(spacing: 10) {
                    Text("Coming to you")
                        .font(.jakarta(10, weight: .bold))
                        .foregroundStyle(Color.sjMuted.opacity(0.6))
                        .kerning(0.8)
                        .textCase(.uppercase)

                    HStack(spacing: 0) {
                        ForEach(teaserItems, id: \.1) { icon, label in
                            VStack(spacing: 5) {
                                Image(icon)
                                    .renderingMode(.template)
                                    .resizable().scaledToFit()
                                    .frame(width: 20, height: 20)
                                    .foregroundStyle(Color.sjAmber.opacity(0.4))
                                Text(LocalizedStringKey(label))
                                    .font(.jakarta(10))
                                    .foregroundStyle(Color.sjMuted.opacity(0.7))
                            }
                            .frame(maxWidth: .infinity)
                        }
                    }
                    .padding(.horizontal, 12)
                }
                .padding(.bottom, 48)
            }
            .padding(.horizontal, 24)
        }
    }

    private let teaserItems: [(String, String)] = [
        ("icon-star-filled", "Top Album"),
        ("icon-bar-chart",   "Activity"),
        ("icon-drama",       "Your Style"),
        ("icon-waveform",    "Genre DNA")
    ]
}

/// A pan that only begins when the swipe is mostly horizontal. When it
/// declines, the touch goes to whatever scrolls vertically underneath (the
/// Taste pager), which a SwiftUI `DragGesture` -- even `.simultaneousGesture`
/// with an axis check in `onChanged` -- doesn't reliably allow: it still
/// claims the touch. Reports the x translation while dragging, and on release
/// a predicted end (translation + velocity × 0.25s) for flick detection.
private struct HorizontalPanRecognizer: UIGestureRecognizerRepresentable {
    let onChanged: (CGFloat) -> Void
    let onEnded: (CGFloat) -> Void

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool {
            guard let pan = g as? UIPanGestureRecognizer else { return true }
            let v = pan.velocity(in: pan.view)
            return abs(v.x) > abs(v.y) * 1.2
        }
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.delegate = context.coordinator
        return pan
    }

    func handleUIGestureRecognizerAction(_ pan: UIPanGestureRecognizer, context: Context) {
        let t = pan.translation(in: pan.view).x
        switch pan.state {
        case .began, .changed:
            onChanged(t)
        case .ended:
            onEnded(t + pan.velocity(in: pan.view).x * 0.25)
        case .cancelled, .failed:
            onEnded(t)
        default:
            break
        }
    }
}

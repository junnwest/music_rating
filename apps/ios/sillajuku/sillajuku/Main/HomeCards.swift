import SwiftUI
import Supabase

// Personal cards between Home's Explore posts. Ports web's
// components/sj/HomeModules.tsx + lib/feed/cardPlacement.ts; data from
// GET /api/feed/home/modules (lib/feed/modules.ts), kept off /api/feed/home
// on purpose so that route's entries never change shape under this app.
//
//   Similar albums  one card per seed album (an album you rated >= 4.0) with
//                   unrated albums near its artist; up to 3 from the server.
//   Listened yet?   one card per album, up to 4: due Listen Later albums
//                   first, then unrated albums this device opened 1 h to
//                   30 days ago (RecentlyOpened below).
//
// Several of each, alternating, starting with a random kind; the first after
// post 2 or 3, then one every 3-5 posts, re-rolled on every load/refresh.
// x hides that one card on this device (Similar 7 days, an album 21 days).

// MARK: - API models

struct HomeModulesResponse: Decodable {
    let similar: [SimilarModule]
    let rateLater: [RateLaterEntry]

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        similar = (try? c.decode([SimilarModule].self, forKey: .similar)) ?? []
        rateLater = (try? c.decode([RateLaterEntry].self, forKey: .rateLater)) ?? []
    }
    enum CodingKeys: String, CodingKey { case similar, rateLater }
}

/// lib/feed/modules.ts ModuleAlbum (camelCase JSON, unlike Release's DB keys).
struct ModuleAlbum: Decodable {
    let id: UUID
    let title: String
    let titleNative: String?
    let artist: String
    let artistNative: String?
    let coverUrl: String?
    let releaseType: String?
    let releaseDate: String?

    var asRelease: Release {
        Release(id: id, title: title, artist: artist, coverUrl: coverUrl,
                releaseType: releaseType, releaseDate: releaseDate,
                titleNative: titleNative, artistNative: artistNative,
                tracklist: nil, totalTracks: nil)
    }
}

/// lib/tasteMap/nearby.ts NearbyAlbum (only the fields the card shows).
struct NearbyPick: Decodable, Identifiable {
    let id: UUID
    let title: String
    let artist: String
    let coverUrl: String?
    let tags: [String]

    var asRelease: Release {
        Release(id: id, title: title, artist: artist, coverUrl: coverUrl,
                releaseType: nil, releaseDate: nil, titleNative: nil, artistNative: nil,
                tracklist: nil, totalTracks: nil)
    }
}

struct SimilarModule: Decodable {
    let seed: ModuleAlbum
    let albums: [NearbyPick]
}

struct RateLaterEntry: Decodable {
    let album: ModuleAlbum
}

// MARK: - Recently opened albums (device-local)

/// Albums this device opened recently, newest first, for the Listened yet?
/// fallback. Nothing about album opens is stored server-side. Written by
/// AlbumDetailView. Mirrors web's lib/sj/recentlyOpened.ts.
enum RecentlyOpened {
    private static let key = "sj-recent-albums"
    private static let maxCount = 30

    struct Entry: Codable {
        let release: Release
        let at: Date
    }

    static func read() -> [Entry] {
        guard let data = UserDefaults.standard.data(forKey: key) else { return [] }
        return (try? JSONDecoder().decode([Entry].self, from: data)) ?? []
    }

    static func record(_ release: Release) {
        let next = [Entry(release: release, at: Date())] + read().filter { $0.release.id != release.id }
        if let data = try? JSONEncoder().encode(Array(next.prefix(maxCount))) {
            UserDefaults.standard.set(data, forKey: key)
        }
    }
}

// MARK: - Placement (port of lib/feed/cardPlacement.ts)

enum CardPlacement {
    /// mulberry32, same as web: one seed gives one layout for the whole visit.
    static func rng(_ seed: Double) -> () -> Double {
        var a = UInt32(truncatingIfNeeded: Int64(seed * 4_294_967_296))
        return {
            a = a &+ 0x6D2B79F5
            var t = a
            t = (t ^ (t >> 15)) &* (t | 1)
            t ^= t &+ ((t ^ (t >> 7)) &* (t | 61))
            return Double(t ^ (t >> 14)) / 4_294_967_296
        }
    }

    /// Post indexes (0-based) each card follows: after post 2 or 3, then every 3-5 posts.
    static func slots(count: Int, seed: Double) -> [Int] {
        let next = rng(seed)
        var out: [Int] = []
        var at = 1 + Int(next() * 2)
        for _ in 0..<count {
            out.append(at)
            at += 3 + Int(next() * 3)
        }
        return out
    }

    /// Alternate two lists, starting with either by seed; leftovers go last.
    static func interleave<T>(_ a: [T], _ b: [T], seed: Double) -> [T] {
        let (first, second) = rng(seed + 0.5)() < 0.5 ? (a, b) : (b, a)
        var out: [T] = []
        for i in 0..<max(first.count, second.count) {
            if i < first.count { out.append(first[i]) }
            if i < second.count { out.append(second[i]) }
        }
        return out
    }
}

// MARK: - Model

enum HomeCard: Identifiable {
    case similar(SimilarModule)
    case rate(Release)

    var id: String {
        switch self {
        case .similar(let m): return "similar:\(m.seed.id.uuidString.lowercased())"
        case .rate(let r):    return "rate:\(r.id.uuidString.lowercased())"
        }
    }
}

@Observable
final class HomeCardsModel {
    private(set) var cards: [HomeCard] = []
    private var slots: [Int] = []

    private var response: HomeModulesResponse?
    /// Opened albums the viewer hasn't rated (checked against `ratings` on load).
    private var openedUnrated: [Release] = []
    private var hidden: Set<String> = []
    private var seed = Double.random(in: 0..<1)
    private var generation = 0

    private static let hideKey = "sj-home-cards-hidden"
    private static let hideSimilarDays = 7.0
    private static let hideAlbumDays = 21.0
    private static let openedMinAge: TimeInterval = 3600
    private static let openedMaxAge: TimeInterval = 30 * 86400
    private static let rateCardsMax = 4

    /// Signed out: clears the cards. Every call re-rolls the layout.
    func load(userId: UUID?) async {
        generation += 1
        let mine = generation
        guard let userId else {
            response = nil; openedUnrated = []; rebuild(); return
        }
        seed = Double.random(in: 0..<1)
        hidden = Self.readHidden()

        async let fetched: HomeModulesResponse? = WebAPI.get("api/feed/home/modules", authed: true)
        async let opened = Self.unratedOpened(userId: userId)
        let (r, o) = await (fetched, opened)
        guard mine == generation else { return }
        // A failed fetch keeps whatever cards were already showing.
        if let r { response = r }
        openedUnrated = o
        rebuild()
    }

    /// Cards that follow post `index`; on a feed shorter than the first slot,
    /// the first card follows the last post.
    func cards(after index: Int, lastIndex: Int) -> [HomeCard] {
        cards.indices.filter { k in
            slots[k] == index || (k == 0 && slots[0] > lastIndex && index == lastIndex)
        }.map { cards[$0] }
    }

    func hide(_ card: HomeCard) {
        let days: Double
        if case .similar = card { days = Self.hideSimilarDays } else { days = Self.hideAlbumDays }
        let now = Date().timeIntervalSince1970
        var map = (UserDefaults.standard.dictionary(forKey: Self.hideKey) as? [String: Double] ?? [:])
            .filter { $0.value > now }   // drop expired entries so the map can't grow forever
        map[card.id] = now + days * 86400
        UserDefaults.standard.set(map, forKey: Self.hideKey)
        hidden.insert(card.id)
        rebuild()
    }

    private func rebuild() {
        guard let response else { cards = []; slots = []; return }
        let similar = response.similar.map(HomeCard.similar).filter { !hidden.contains($0.id) }
        // Listen Later first (the server checked those are unrated), then opens.
        let saved = response.rateLater.map { $0.album.asRelease }
        let savedIds = Set(saved.map(\.id))
        let rate = (saved + openedUnrated.filter { !savedIds.contains($0.id) })
            .map(HomeCard.rate)
            .filter { !hidden.contains($0.id) }
            .prefix(Self.rateCardsMax)
        cards = CardPlacement.interleave(similar, Array(rate), seed: seed)
        slots = CardPlacement.slots(count: cards.count, seed: seed)
    }

    private static func readHidden() -> Set<String> {
        let now = Date().timeIntervalSince1970
        let map = UserDefaults.standard.dictionary(forKey: hideKey) as? [String: Double] ?? [:]
        return Set(map.filter { $0.value > now }.keys)
    }

    private static func unratedOpened(userId: UUID) async -> [Release] {
        let now = Date()
        let candidates = RecentlyOpened.read()
            .filter { now.timeIntervalSince($0.at) >= openedMinAge && now.timeIntervalSince($0.at) <= openedMaxAge }
            .map(\.release)
        guard !candidates.isEmpty else { return [] }
        struct Row: Decodable {
            let releaseGroupId: UUID
            let score: Double?
            enum CodingKeys: String, CodingKey { case releaseGroupId = "release_group_id"; case score }
        }
        // No answer = can't tell what's rated, so skip the fallback this time.
        guard let rows: [Row] = try? await supabase
            .from("ratings").select("release_group_id, score")
            .eq("user_id", value: userId)
            .in("release_group_id", values: candidates.map(\.id.uuidString))
            .execute().value
        else { return [] }
        let rated = Set(rows.filter { $0.score != nil }.map(\.releaseGroupId))
        return candidates.filter { !rated.contains($0.id) }
    }
}

// MARK: - Views

struct HomeCardView: View {
    let card: HomeCard
    let ratingStep: Double
    let onHide: () -> Void

    var body: some View {
        switch card {
        case .similar(let module):
            SimilarCardView(module: module, onHide: onHide)
        case .rate(let release):
            // Rated here = the card stays (showing the score) until the next
            // load, which no longer offers it.
            RateCardView(release: release, ratingStep: ratingStep, onHide: onHide)
        }
    }
}

private struct HomeCardShell<Content: View>: View {
    let label: LocalizedStringKey
    let onHide: () -> Void
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(label)
                    .font(.jakarta(12, weight: .bold))
                    .foregroundStyle(Color.sjBlue)
                Spacer()
                Button(action: onHide) {
                    Image(systemName: "xmark")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Color.sjMuted)
                        .frame(width: 32, height: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text("Hide"))
            }
            .padding(.leading, 14)
            .padding(.trailing, 4)
            .padding(.top, 4)
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.sjSurface)
        .clipShape(RoundedRectangle(cornerRadius: 16))
        .shadow(color: .black.opacity(0.05), radius: 4, x: 0, y: 1)
    }
}

private struct SimilarCardView: View {
    let module: SimilarModule
    let onHide: () -> Void

    var body: some View {
        HomeCardShell(label: "Similar albums", onHide: onHide) {
            let seed = module.seed.asRelease
            NavigationLink(value: seed) {
                HStack(spacing: 10) {
                    CoverImage(url: seed.coverUrl, cornerRadius: 6)
                        .frame(width: 40, height: 40)
                        .accessibilityHidden(true)
                    HStack(spacing: 0) {
                        Text(seed.displayTitle)
                            .font(.jakarta(14, weight: .bold)).foregroundStyle(Color.sjInk)
                            .lineLimit(1)
                            .layoutPriority(1)
                        Text(" · " + seed.displayArtist)
                            .font(.jakarta(14, weight: .medium)).foregroundStyle(Color.sjMuted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 14)
                .padding(.bottom, 4)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 10) {
                    ForEach(module.albums) { pick in
                        pickTile(pick)
                    }
                }
                .padding(.horizontal, 14)
            }
            .padding(.top, 10)
            .padding(.bottom, 14)
        }
    }

    private func pickTile(_ pick: NearbyPick) -> some View {
        NavigationLink(value: pick.asRelease) {
            VStack(alignment: .leading, spacing: 2) {
                CoverImage(url: pick.coverUrl, cornerRadius: 8)
                    .frame(width: 112, height: 112)
                    .accessibilityHidden(true)
                Text(pick.title)
                    .font(.jakarta(13, weight: .bold)).foregroundStyle(Color.sjInk)
                    .lineLimit(2).multilineTextAlignment(.leading)
                    .padding(.top, 4)
                Text(pick.artist)
                    .font(.jakarta(12)).foregroundStyle(Color.sjMuted).lineLimit(1)
                if let tag = pick.tags.first {
                    Text(tag)
                        .font(.jakarta(10.5, weight: .semibold))
                        .foregroundStyle(Color.sjBlue)
                        .lineLimit(1)
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background(Color.sjBlue.opacity(0.1))
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                        .padding(.top, 2)
                }
            }
            .frame(width: 112, alignment: .leading)
        }
        .buttonStyle(.plain)
    }
}

private struct RateCardView: View {
    let release: Release
    let ratingStep: Double
    let onHide: () -> Void

    var body: some View {
        HomeCardShell(label: "Listened yet?", onHide: onHide) {
            HStack(spacing: 14) {
                NavigationLink(value: release) {
                    HStack(spacing: 14) {
                        CoverImage(url: release.coverUrl, cornerRadius: 8)
                            .frame(width: 64, height: 64)
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(release.displayTitle)
                                .font(.jakarta(15, weight: .bold)).foregroundStyle(Color.sjInk).lineLimit(1)
                            Text(release.displayArtist)
                                .font(.jakarta(13)).foregroundStyle(Color.sjMuted).lineLimit(1)
                        }
                        Spacer(minLength: 0)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                AlbumRateButton(release: release, ratingStep: ratingStep, size: 40)
            }
            .padding(.horizontal, 14)
            .padding(.bottom, 14)
        }
    }
}

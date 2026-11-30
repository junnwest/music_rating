import SwiftUI
import Supabase

// MARK: - Model

struct AppNotification: Codable, Identifiable {
    let id: UUID
    /// var: a confirmed follow request reads as "follow" locally (FollowRelations.display).
    var type: String
    let createdAt: Date
    let ratingId: UUID?
    let mixId: UUID?
    let mixShareId: UUID?
    let actorId: UUID?
    /// following_rating only: consecutive ratings folded into this row
    /// (migration 20261017000001). Optional so a missing column decodes.
    let groupCount: Int?
    let actor: Actor?
    let rating: RatingInfo?
    let mix: MixInfo?
    let mixShare: MixShareInfo?

    struct Actor: Codable {
        let username: String?
        let displayName: String?
        let avatarUrl: String?
        enum CodingKeys: String, CodingKey {
            case username; case displayName = "display_name"; case avatarUrl = "avatar_url"
        }
        var handle: String { username ?? displayName ?? String(localized: "someone") }
    }

    struct RatingInfo: Codable {
        let releaseGroups: ReleaseInfo?
        struct ReleaseInfo: Codable {
            let id: UUID
            let title: String
            let artistDisplay: String
            let titleNative: String?
            let coverUrl: String?
            let primaryArtist: NativeArtistRef?
            enum CodingKeys: String, CodingKey {
                case id
                case title
                case artistDisplay = "artist_display"
                case titleNative   = "native_title"
                case coverUrl      = "cover_url"
                case primaryArtist = "artists"
            }
            var artistNative: String? { primaryArtist?.nameNative }
            var displayTitle: String { titleNative?.isPredominantlyHangul == true ? titleNative! : title }
            var displayArtist: String { artistNative?.isPredominantlyHangul == true ? artistNative! : artistDisplay }
        }
        enum CodingKeys: String, CodingKey {
            case releaseGroups = "release_groups"
        }
    }

    struct MixInfo: Codable {
        let id: UUID
        let userId: UUID
        let name: String
        let description: String?
        let isPublic: Bool
        let isDefault: Bool
        let createdAt: Date
        var kind: String? = nil
        enum CodingKeys: String, CodingKey {
            case id, name, description, kind
            case userId = "user_id"; case isPublic = "is_public"
            case isDefault = "is_default"; case createdAt = "created_at"
        }
    }

    struct MixShareInfo: Codable {
        let mixes: MixInfo?
    }

    enum CodingKeys: String, CodingKey {
        case id, type, actor, rating, mix
        case createdAt     = "created_at"
        case ratingId      = "rating_id"
        case mixId         = "mix_id"
        case mixShareId    = "mix_share_id"
        case actorId       = "actor_id"
        case groupCount    = "group_count"
        case mixShare      = "mix_share"
    }

    /// A grouped "rated n albums" -- several posts, so it opens their profile.
    private var isRatingGroup: Bool { type == "following_rating" && (groupCount ?? 1) > 1 }

    // A like/comment notification is about a specific post (the rating, with its own review
    // text/like-comment thread) -- linking to the bare release page loses that entirely
    // (AlbumDetailView only shows aggregate community stats, never individual posts). These
    // open the post's author's profile, scrolled to the post (DeepLink.post → PostLocator).
    // following_comment's post can belong to a third person, so the author is looked up.
    var postRatingId: UUID? {
        guard ["like", "comment", "following_rating", "following_comment"].contains(type),
              !isRatingGroup, let ratingId else { return nil }
        return ratingId
    }

    var actorDestination: UserProfileDestination? {
        guard ["follow", "follow_request", "follow_accept"].contains(type) || isRatingGroup,
              let actorId else { return nil }
        return UserProfileDestination(userId: actorId, handle: actor?.handle ?? String(localized: "someone"))
    }

    var mixDestination: Mix? {
        if type == "mix_like", let m = mix {
            return Mix(id: m.id, userId: m.userId, name: m.name, isPublic: m.isPublic,
                       isDefault: m.isDefault, createdAt: m.createdAt, description: m.description, kind: m.kind)
        }
        if (type == "mix_share_like" || type == "mix_share_comment"), let m = mixShare?.mixes {
            return Mix(id: m.id, userId: m.userId, name: m.name, isPublic: m.isPublic,
                       isDefault: m.isDefault, createdAt: m.createdAt, description: m.description, kind: m.kind)
        }
        return nil
    }

    var bodyText: String {
        let who = "@" + (actor?.handle ?? String(localized: "someone"))
        switch type {
        case "like":
            if let title = rating?.releaseGroups?.displayTitle {
                return String(format: String(localized: "%@ liked your rating of %@"), who, title)
            }
            return String(format: String(localized: "%@ liked your rating"), who)
        case "comment":
            if let title = rating?.releaseGroups?.displayTitle {
                return String(format: String(localized: "%@ commented on %@"), who, title)
            }
            return String(format: String(localized: "%@ commented on your rating"), who)
        case "follow":
            return String(format: String(localized: "%@ started following you"), who)
        case "follow_request":
            return String(format: String(localized: "%@ requested to follow you"), who)
        case "follow_accept":
            return String(format: String(localized: "%@ accepted your follow request"), who)
        case "mix_like":
            if let name = mix?.name {
                return String(format: String(localized: "%@ liked your mix \"%@\""), who, name)
            }
            return String(format: String(localized: "%@ liked your mix"), who)
        case "mix_share_like":
            return String(format: String(localized: "%@ liked your shared mix"), who)
        case "mix_share_comment":
            return String(format: String(localized: "%@ commented on your shared mix"), who)
        case "following_rating":
            if let n = groupCount, n > 1 {
                return String(format: String(localized: "%@ rated %lld albums"), who, n)
            }
            if let title = rating?.releaseGroups?.displayTitle {
                return String(format: String(localized: "%@ rated %@"), who, title)
            }
            return String(format: String(localized: "%@ rated an album"), who)
        case "following_comment":
            if let title = rating?.releaseGroups?.displayTitle {
                return String(format: String(localized: "%@ commented on a rating of %@"), who, title)
            }
            return String(format: String(localized: "%@ left a comment"), who)
        default:
            return String(format: String(localized: "%@ interacted with your content"), who)
        }
    }

    var iconName: String {
        switch type {
        case "like", "mix_like", "mix_share_like":   return "icon-heart-filled"
        case "comment", "mix_share_comment",
             "following_comment":                    return "icon-message-square"
        case "following_rating":                     return "icon-star"
        case "follow", "follow_request":             return "icon-user-plus"
        case "follow_accept":                        return "icon-check"
        default:                                     return "icon-bell"
        }
    }

    var iconColor: Color {
        switch type {
        case "like", "mix_like", "mix_share_like":           return .red
        case "comment", "mix_share_comment",
             "following_comment", "following_rating":        return Color.sjAmber
        case "follow", "follow_request", "follow_accept":    return Color.sjAmber
        default:                                             return Color.sjMuted
        }
    }
}

// MARK: - View

struct NotificationsView: View {
    @Environment(AppState.self) private var appState
    @State private var notifications: [AppNotification] = []
    @State private var requests: [FollowService.Request] = []
    @State private var isLoading = true
    @State private var relations = FollowRelations()
    @State private var actions = FollowRowActions()

    /// Pending requests not yet answered here -- the "Follow requests" row.
    private var pendingRequests: [FollowService.Request] {
        requests.filter { !relations.confirmed.contains($0.requesterId) && !relations.declined.contains($0.requesterId) }
    }

    private var visibleNotifications: [AppNotification] {
        notifications.compactMap { relations.display($0) }
    }

    var body: some View {
        Group {
            if isLoading {
                ProgressView()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if visibleNotifications.isEmpty && pendingRequests.isEmpty {
                VStack(spacing: 14) {
                    Image("icon-bell")
                        .renderingMode(.template)
                        .resizable().scaledToFit()
                        .frame(width: 44, height: 44)
                        .foregroundStyle(Color.sjBorder)
                    Text("No notifications yet")
                        .font(.jakarta(15))
                        .foregroundStyle(Color.sjMuted)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List {
                    // Every pending request, however old -- the list below only
                    // holds the newest 60 notifications.
                    if !pendingRequests.isEmpty {
                        NavigationLink(destination: FollowRequestsView(requests: requests, relations: relations)) {
                            FollowRequestsHeader(requests: pendingRequests)
                        }
                        .listRowBackground(Color.sjSurface)
                        .listRowSeparatorTint(Color.sjBorder.opacity(0.5))
                    }
                    ForEach(visibleNotifications) { notif in
                        row(for: notif)
                            .listRowBackground(Color.sjSurface)
                            .listRowSeparatorTint(Color.sjBorder.opacity(0.5))
                    }
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
            }
        }
        .background(Color.sjCream.ignoresSafeArea())
        .navigationTitle("Notifications")
        .navigationBarTitleDisplayMode(.inline)
        .followRowAlerts(actions, relations: relations)
        .task {
            await load()
            await markAllRead()
        }
    }

    @ViewBuilder
    private func row(for notif: AppNotification) -> some View {
        if let ratingId = notif.postRatingId {
            // Same route as a /post/<id> link: MainTabView pushes the
            // author's profile onto this stack (or, for your own post,
            // switches to the Profile tab).
            Button { appState.pendingDeepLink = .post(ratingId: ratingId) } label: {
                HStack(spacing: 0) {
                    NotificationRow(notif: notif)
                    // Stands in for the disclosure chevron the
                    // NavigationLink rows around it get.
                    Image(systemName: "chevron.right")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.tertiary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        } else if let dest = notif.actorDestination {
            NavigationLink(value: dest) {
                NotificationRow(notif: notif) {
                    FollowRowTrailing(notif: notif, relations: relations, actions: actions)
                }
            }
        } else if let mix = notif.mixDestination {
            // Direct destination, not NavigationLink(value:) -- this
            // view is its own distinct navigation stack, matching the
            // convention already used for MixDetailView elsewhere.
            NavigationLink(destination: MixDetailView(mix: mix)) {
                NotificationRow(notif: notif)
            }
        } else {
            NotificationRow(notif: notif)
        }
    }

    private func load() async {
        guard let userId = supabase.auth.currentUser?.id else { isLoading = false; return }
        isLoading = true
        async let notificationsFetch: [AppNotification] = (try? await supabase
            .from("notifications")
            .select("id, type, created_at, rating_id, mix_id, mix_share_id, actor_id, group_count, actor:actor_id(username, display_name, avatar_url), rating:rating_id(release_groups(id, title, artist_display, native_title, cover_url, artists!release_groups_primary_artist_id_fkey(name_native))), mix:mix_id(id, user_id, name, description, is_public, is_default, created_at, kind), mix_share:mix_share_id(mixes(id, user_id, name, description, is_public, is_default, created_at, kind))")
            .eq("user_id", value: userId)
            .order("created_at", ascending: false)
            .limit(60)
            .execute()
            .value) ?? []
        async let requestsFetch = FollowService.incomingRequests()
        let (n, r) = await (notificationsFetch, requestsFetch)
        // Follow buttons need to know where you stand with each person.
        let people = n.filter { $0.type == "follow" || $0.type == "follow_request" }.compactMap(\.actorId)
            + r.map(\.requesterId)
        await relations.load(people)
        notifications = n
        requests = r
        isLoading = false
    }

    private func markAllRead() async {
        guard let userId = supabase.auth.currentUser?.id else { return }
        struct Patch: Encodable {
            let notificationsLastSeenAt: Date
            enum CodingKeys: String, CodingKey {
                case notificationsLastSeenAt = "notifications_last_seen_at"
            }
        }
        _ = try? await supabase
            .from("profiles")
            .update(Patch(notificationsLastSeenAt: Date()))
            .eq("id", value: userId)
            .execute()
    }
}

// MARK: - Follow requests

/// Every pending request (Instagram's "Follow requests" screen). Answered
/// rows stay: a confirmed one turns into "started following you" with a
/// Follow back button; a declined one disappears.
struct FollowRequestsView: View {
    let requests: [FollowService.Request]
    let relations: FollowRelations
    @State private var actions = FollowRowActions()

    private var rows: [AppNotification] {
        requests.compactMap { r in
            relations.display(AppNotification(
                id: r.requesterId, type: "follow_request", createdAt: r.createdAt,
                ratingId: nil, mixId: nil, mixShareId: nil, actorId: r.requesterId, groupCount: nil,
                actor: .init(username: r.requester?.username, displayName: r.requester?.displayName,
                             avatarUrl: r.requester?.avatarUrl),
                rating: nil, mix: nil, mixShare: nil))
        }
    }

    var body: some View {
        Group {
            if rows.isEmpty {
                Text("No follow requests")
                    .font(.jakarta(15))
                    .foregroundStyle(Color.sjMuted)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List(rows) { notif in
                    Group {
                        if let dest = notif.actorDestination {
                            NavigationLink(value: dest) {
                                NotificationRow(notif: notif) {
                                    FollowRowTrailing(notif: notif, relations: relations, actions: actions)
                                }
                            }
                        } else {
                            NotificationRow(notif: notif) {
                                FollowRowTrailing(notif: notif, relations: relations, actions: actions)
                            }
                        }
                    }
                    .listRowBackground(Color.sjSurface)
                    .listRowSeparatorTint(Color.sjBorder.opacity(0.5))
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
            }
        }
        .background(Color.sjCream.ignoresSafeArea())
        .navigationTitle("Follow requests")
        .navigationBarTitleDisplayMode(.inline)
        .followRowAlerts(actions, relations: relations)
    }
}

/// "Follow requests · @a and 2 others" at the top of Notifications.
private struct FollowRequestsHeader: View {
    let requests: [FollowService.Request]

    private var subtitle: String {
        let first = "@" + (requests.first?.requester?.username ?? requests.first?.requester?.displayName
            ?? String(localized: "someone"))
        return requests.count > 1
            ? String(format: String(localized: "%@ and %lld others"), first, requests.count - 1)
            : first
    }

    var body: some View {
        HStack(spacing: 13) {
            Group {
                if let urlStr = requests.first?.requester?.avatarUrl, let url = URL(string: urlStr) {
                    CachedImage(url: url) { DefaultAvatarView(size: 38) }
                        .scaledToFill()
                } else {
                    DefaultAvatarView(size: 38)
                }
            }
            .frame(width: 38, height: 38)
            .clipShape(Circle())
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 3) {
                Text("Follow requests")
                    .font(.jakarta(14, weight: .semibold))
                    .foregroundStyle(Color.sjInk)
                Text(subtitle)
                    .font(.jakarta(12))
                    .foregroundStyle(Color.sjMuted)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 10)
    }
}

// MARK: - Row actions

/// Per-screen UI state for the follow buttons: the private-unfollow
/// confirmation and the failure alert. Kept per screen (not in the shared
/// FollowRelations) so a pushed FollowRequestsView and the Notifications
/// screen under it don't both try to present the same dialog.
@MainActor @Observable
final class FollowRowActions {
    var pendingUnfollow: PendingUnfollow?
    var showError = false

    struct PendingUnfollow: Identifiable {
        let id: UUID
        let handle: String
    }

    func respond(_ relations: FollowRelations, to requester: UUID, accept: Bool) {
        Task {
            let ok = await relations.respond(to: requester, accept: accept)
            if !ok { showError = true }
        }
    }

    func tapFollow(_ relations: FollowRelations, _ id: UUID, handle: String) {
        if relations.needsUnfollowConfirm(id) {
            pendingUnfollow = PendingUnfollow(id: id, handle: handle)
            return
        }
        Task {
            let ok = await relations.tapFollow(id)
            if !ok { showError = true }
        }
    }

    func confirmUnfollow(_ relations: FollowRelations, _ id: UUID) {
        Task {
            let ok = await relations.tapFollow(id)
            if !ok { showError = true }
        }
    }
}

/// Confirm / Delete on a request; the follow button on "started following you".
private struct FollowRowTrailing: View {
    let notif: AppNotification
    let relations: FollowRelations
    let actions: FollowRowActions

    var body: some View {
        if let actor = notif.actorId {
            if notif.type == "follow_request" {
                FollowRequestButtons(isBusy: relations.busy.contains(actor)) { accept in
                    actions.respond(relations, to: actor, accept: accept)
                }
            } else if notif.type == "follow", let rel = relations.relations[actor] {
                FollowRowButton(relationship: rel, isBusy: relations.busy.contains(actor)) {
                    actions.tapFollow(relations, actor, handle: notif.actor?.handle ?? "")
                }
            }
        }
    }
}

private extension View {
    func followRowAlerts(_ actions: FollowRowActions, relations: FollowRelations) -> some View {
        @Bindable var actions = actions
        return self
            .confirmationDialog(
                String(format: String(localized: "Unfollow @%@?"), actions.pendingUnfollow?.handle ?? ""),
                isPresented: Binding(
                    get: { actions.pendingUnfollow != nil },
                    set: { if !$0 { actions.pendingUnfollow = nil } }),
                titleVisibility: .visible,
                presenting: actions.pendingUnfollow
            ) { pending in
                Button("Unfollow", role: .destructive) { actions.confirmUnfollow(relations, pending.id) }
            } message: { _ in
                Text("Their ratings and Mixes will be hidden until they approve a new request.")
            }
            .alert("Couldn't update. Try again.", isPresented: $actions.showError) {
                Button("OK", role: .cancel) {}
            }
    }
}

// MARK: - Row

private struct NotificationRow<Trailing: View>: View {
    let notif: AppNotification
    /// Buttons on the right: Confirm / Delete, or the follow button.
    @ViewBuilder var trailing: Trailing

    // Every notification type in this system is actor-driven (like/comment/follow/mix_like/
    // mix_share_like/mix_share_comment all set actor_id
    // to the acting user) -- so the actor's own avatar is always the more informative image, with
    // the old icon-only circle demoted to a small type badge in the corner (who did it + what
    // they did, instead of just what).
    private var avatar: some View {
        Group {
            if let urlStr = notif.actor?.avatarUrl, let url = URL(string: urlStr) {
                CachedImage(url: url) { defaultAvatar }
                    .scaledToFill()
            } else {
                defaultAvatar
            }
        }
        .frame(width: 38, height: 38)
        .clipShape(Circle())
    }

    private var defaultAvatar: some View {
        DefaultAvatarView(size: 38)
    }

    private var typeBadge: some View {
        ZStack {
            Circle()
                .fill(notif.iconColor)
                .frame(width: 18, height: 18)
            Image(notif.iconName)
                .renderingMode(.template)
                .resizable().scaledToFit()
                .frame(width: 9, height: 9)
                .foregroundStyle(.white)
        }
        .overlay(Circle().stroke(Color.sjCream, lineWidth: 2))
    }

    var body: some View {
        HStack(alignment: .top, spacing: 13) {
            ZStack(alignment: .bottomTrailing) {
                avatar
                typeBadge
                    .offset(x: 3, y: 3)
            }
            .accessibilityHidden(true) // bodyText alongside already names the actor and the action

            VStack(alignment: .leading, spacing: 3) {
                Text(notif.bodyText)
                    .font(.jakarta(14))
                    .foregroundStyle(Color.sjInk)
                    .fixedSize(horizontal: false, vertical: true)
                Text(notif.createdAt.relativeTimeString)
                    .font(.jakarta(12))
                    .foregroundStyle(Color.sjMuted)
            }

            Spacer(minLength: 0)

            // Borderless so each button takes its own tap instead of the
            // row's NavigationLink. Natural width, always: the body text
            // wraps instead. Without this the HStack squeezed the buttons
            // and broke "Confirm"/"Delete" over two lines.
            trailing
                .buttonStyle(.borderless)
                .fixedSize()
                .padding(.top, 4)
        }
        .padding(.vertical, 10)
    }
}

extension NotificationRow where Trailing == EmptyView {
    init(notif: AppNotification) {
        self.init(notif: notif) { EmptyView() }
    }
}

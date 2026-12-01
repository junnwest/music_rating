import SwiftUI

/// Follow buttons on notification rows, Instagram-style: Confirm turns a
/// request into "started following you" with a Follow back button, and that
/// button follows / requests / unfollows in place.
///
/// Shared by NotificationsView and FollowRequestsView, so a request answered
/// in one reads as answered in the other. (The server converts or deletes
/// the notification itself -- migration 20261129000000 -- so a reload agrees.)
@MainActor @Observable
final class FollowRelations {
    private(set) var relations: [UUID: FollowService.Relationship] = [:]
    /// Requests confirmed / declined this session.
    private(set) var confirmed: Set<UUID> = []
    private(set) var declined: Set<UUID> = []
    /// Accounts with a call in flight (their buttons are disabled).
    private(set) var busy: Set<UUID> = []

    func load(_ ids: [UUID]) async {
        let fresh = await FollowService.relationships(with: ids)
        relations.merge(fresh) { _, new in new }
    }

    /// The row as it should read now: an answered request becomes "follow"
    /// (confirmed) or disappears (declined).
    func display(_ notif: AppNotification) -> AppNotification? {
        guard notif.type == "follow_request", let actor = notif.actorId else { return notif }
        if declined.contains(actor) { return nil }
        if confirmed.contains(actor) {
            var converted = notif
            converted.type = "follow"
            return converted
        }
        return notif
    }

    /// Confirm / Delete. false = failed; the request is still there.
    func respond(to requester: UUID, accept: Bool) async -> Bool {
        busy.insert(requester)
        defer { busy.remove(requester) }
        guard await FollowService.respond(to: requester, accept: accept) else { return false }
        if accept {
            confirmed.insert(requester)
            if relations[requester] != nil {
                relations[requester]?.followsYou = true
            } else {
                await load([requester])
            }
        } else {
            declined.insert(requester)
        }
        return true
    }

    /// Follow back / Request / withdraw / unfollow. A private account's
    /// unfollow is confirmed by the view first (see `needsUnfollowConfirm`).
    /// false = failed; the button keeps its old state.
    func tapFollow(_ id: UUID) async -> Bool {
        guard let rel = relations[id] else { return false }
        busy.insert(id)
        defer { busy.remove(id) }
        switch rel.state {
        case .none:
            let state = await FollowService.follow(id)
            relations[id]?.state = state
            return state != .none
        case .requested, .following:
            await FollowService.unfollow(id)
            // unfollow() doesn't report errors -- re-read what actually happened.
            let state = await FollowService.status(of: id)?.state ?? .none
            relations[id]?.state = state
            return state == .none
        }
    }

    /// Unfollowing a private account locks it again, so it asks first --
    /// same as the profile's Following button.
    func needsUnfollowConfirm(_ id: UUID) -> Bool {
        guard let rel = relations[id] else { return false }
        return rel.state == .following && rel.isPrivate
    }
}

/// Follow back / Follow / Request / Requested / Following.
struct FollowRowButton: View {
    let relationship: FollowService.Relationship
    let isBusy: Bool
    let action: () -> Void

    private var label: LocalizedStringKey {
        switch relationship.state {
        case .following: return "Following"
        case .requested: return "Requested"
        case .none:
            return relationship.followsYou ? "Follow back" : (relationship.isPrivate ? "Request" : "Follow")
        }
    }

    var body: some View {
        let active = relationship.state != .none
        Button(action: action) {
            Text(label)
                .font(.jakarta(12, weight: .semibold))
                .lineLimit(1)
                .foregroundStyle(active ? Color.sjInk : Color.sjCream)
                .padding(.horizontal, 12).padding(.vertical, 6)
                .background(active ? Color.sjBorder.opacity(0.4) : Color.sjAmber)
                .clipShape(RoundedRectangle(cornerRadius: 8))
        }
        .disabled(isBusy)
        .opacity(isBusy ? 0.5 : 1)
        .animation(.easeInOut(duration: 0.15), value: relationship.state)
        .sensoryFeedback(.impact(weight: .light), trigger: relationship.state)
    }
}

/// Confirm / Delete on a pending follow request.
struct FollowRequestButtons: View {
    let isBusy: Bool
    let respond: (Bool) -> Void

    var body: some View {
        HStack(spacing: 6) {
            Button { respond(true) } label: {
                Text("Confirm")
                    .font(.jakarta(12, weight: .semibold))
                    .lineLimit(1)
                    .foregroundStyle(Color.sjCream)
                    .padding(.horizontal, 12).padding(.vertical, 6)
                    .background(Color.sjAmber)
                    .clipShape(RoundedRectangle(cornerRadius: 8))
            }
            Button { respond(false) } label: {
                Text("Delete")
                    .font(.jakarta(12, weight: .semibold))
                    .lineLimit(1)
                    .foregroundStyle(Color.sjInk)
                    .padding(.horizontal, 12).padding(.vertical, 6)
                    .background(Color.sjBorder.opacity(0.4))
                    .clipShape(RoundedRectangle(cornerRadius: 8))
            }
        }
        .disabled(isBusy)
        .opacity(isBusy ? 0.5 : 1)
    }
}

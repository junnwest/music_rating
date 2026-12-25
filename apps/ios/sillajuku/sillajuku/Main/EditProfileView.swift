import SwiftUI
import PhotosUI
import Supabase

// EditProfileView is presented from multiple places (Settings, the quest
// checklist) that each own their own separate profile-fetching view model --
// ProfileViewModel (the actual Profile tab, avatar/bio display) has no
// reference to whichever one presented this sheet, so a save here can't just
// call a reload closure the way single-owner sheets do. Same fix this
// codebase already uses for the Spotify-token-refresh case in
// sillajukuApp.swift/SearchView.swift: broadcast, let whoever cares listen.
extension Notification.Name {
    static let sjProfileUpdated = Notification.Name("sjProfileUpdated")
}

struct EditProfileView: View {
    let profile: Profile?
    @Environment(\.dismiss) private var dismiss

    @State private var displayName  = ""
    @State private var username     = ""
    @State private var bio          = ""
    @State private var links: [String] = []
    @State private var isSaving     = false
    @State private var errorMessage: String?

    // Avatar
    @State private var selectedPhoto: PhotosPickerItem?
    @State private var pendingAvatarData: Data?
    @State private var pendingAvatarImage: Image?

    var body: some View {
        NavigationStack {
            Form {
                // MARK: Avatar picker
                Section {
                    HStack {
                        Spacer()
                        PhotosPicker(selection: $selectedPhoto, matching: .images) {
                            ZStack(alignment: .bottomTrailing) {
                                avatarView
                                    .frame(width: 90, height: 90)

                                Circle()
                                    .fill(Color.sjInk)
                                    .frame(width: 28, height: 28)
                                    .overlay(
                                        Image("icon-camera")
                                            .renderingMode(.template)
                                            .resizable().scaledToFit()
                                            .frame(width: 12, height: 12)
                                            .foregroundStyle(Color.sjCream)
                                    )
                                    .offset(x: 2, y: 2)
                            }
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(String(localized: "Change profile photo"))
                        Spacer()
                    }
                    .listRowBackground(Color.clear)
                    .padding(.vertical, 8)
                }

                // MARK: Display name
                Section("Display Name") {
                    TextField("Your name", text: $displayName)
                }

                // MARK: Username — @-prefix immediately adjacent to text
                Section("Username") {
                    HStack(spacing: 2) {
                        Text("@")
                            .foregroundStyle(Color.sjMuted)
                        TextField("username", text: Binding(
                            get: { username },
                            set: { username = Username.normalize($0) }
                        ))
                            .autocorrectionDisabled()
                            .textInputAutocapitalization(.never)
                    }
                }

                // MARK: Bio
                Section("Bio") {
                    TextField("Tell people about yourself…", text: $bio, axis: .vertical)
                        .lineLimit(4...6)
                }

                // MARK: Links
                Section {
                    ForEach(links.indices, id: \.self) { i in
                        HStack {
                            // Bounds-checked: removing a row can re-render this
                            // field once more with a stale index.
                            TextField("https://", text: Binding(
                                get: { links.indices.contains(i) ? links[i] : "" },
                                set: { if links.indices.contains(i) { links[i] = $0 } }
                            ))
                                .keyboardType(.URL)
                                .textContentType(.URL)
                                .autocorrectionDisabled()
                                .textInputAutocapitalization(.never)
                            Button {
                                links.remove(at: i)
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .foregroundStyle(Color.sjMuted)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(String(localized: "Remove link"))
                        }
                    }
                    if links.count < SocialLinks.maxCount {
                        Button {
                            links.append("")
                        } label: {
                            Label("Add link", systemImage: "plus")
                        }
                    }
                } header: {
                    Text("Links")
                } footer: {
                    Text("YouTube, Instagram, your streaming channel, a website. Up to 5.")
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .foregroundStyle(.red)
                            .font(.jakarta(13))
                    }
                }
            }
            .navigationTitle("Edit Profile")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Save") { Task { await save() } }
                        .fontWeight(.semibold)
                        .disabled(isSaving)
                }
            }
            .onAppear { loadCurrentValues() }
            .onChange(of: selectedPhoto) { _, newItem in
                Task { await loadSelectedPhoto(newItem) }
            }
        }
    }

    // MARK: - Avatar view

    @ViewBuilder
    private var avatarView: some View {
        if let pendingAvatarImage {
            pendingAvatarImage
                .resizable()
                .scaledToFill()
                .clipShape(Circle())
        } else if let urlStr = profile?.avatarUrl, let url = URL(string: urlStr) {
            CachedImage(url: url) { initialsCircle }
                .scaledToFill()
                .clipShape(Circle())
        } else {
            initialsCircle
        }
    }

    private var initialsCircle: some View {
        Circle()
            .fill(Color.sjAmber.opacity(0.14))
            .overlay(
                Text(String((profile?.displayName ?? displayName).prefix(1).uppercased()).ifEmpty("?"))
                    .font(.jakarta(32, weight: .bold))
                    .foregroundStyle(Color.sjAmber)
            )
    }

    // MARK: - Load selected photo

    private func loadSelectedPhoto(_ item: PhotosPickerItem?) async {
        guard let item,
              let data = try? await item.loadTransferable(type: Data.self),
              let uiImage = UIImage(data: data) else { return }
        // Downsized to <= 600px before upload: the full photo made avatars 1-2 MB (one 2.2 MB)
        // for circles drawn at 36-96pt, and every viewer downloaded all of it (2026-12-24).
        // ImageCache.decode also applies the photo's EXIF orientation.
        let small = ImageCache.decode(data) ?? uiImage
        pendingAvatarData  = small.jpegData(compressionQuality: 0.8)
        pendingAvatarImage = Image(uiImage: uiImage)
    }

    // MARK: - Load current values

    private func loadCurrentValues() {
        displayName = profile?.displayName ?? ""
        username    = profile?.username    ?? ""
        bio         = profile?.bio         ?? ""
        links       = profile?.socialLinks ?? []
    }

    // MARK: - Save

    private func save() async {
        guard let user = supabase.auth.currentUser else { return }
        let trimmedUsername = username.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard Username.isValid(trimmedUsername) else {
            errorMessage = String(localized: "Username must be 3-20 characters and can only contain lowercase letters, numbers, and underscores.")
            return
        }

        var normalizedLinks: [String] = []
        for raw in links where !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            guard let link = SocialLinks.normalize(raw) else {
                errorMessage = String(localized: "One of your links isn’t a valid web address.")
                return
            }
            if !normalizedLinks.contains(link) { normalizedLinks.append(link) }
        }

        isSaving     = true
        errorMessage = nil

        do {
            if trimmedUsername != profile?.username {
                let allowed: Bool = try await supabase
                    .rpc("is_username_allowed", params: ["candidate": trimmedUsername])
                    .execute()
                    .value
                guard allowed else {
                    errorMessage = String(localized: "That username is unavailable.")
                    isSaving = false
                    return
                }
            }
            // Upload avatar if a new one was selected.
            // getPublicURL constructs a URL even without a real upload, so we only
            // include avatar_url in the update when the upload itself succeeds.
            var newAvatarUrl: String? = nil
            if let data = pendingAvatarData {
                let path = "\(user.id.uuidString)/avatar.jpg"
                do {
                    try await supabase.storage
                        .from("avatars")
                        .upload(path, data: data, options: FileOptions(contentType: "image/jpeg", upsert: true))
                    let base = try? supabase.storage
                        .from("avatars")
                        .getPublicURL(path: path)
                        .absoluteString
                    // Append a timestamp so the iOS URLSession cache is invalidated
                    // on every upload (the path is fixed per user, so without this
                    // the old avatar stays cached until the app is restarted).
                    newAvatarUrl = base.map { "\($0)?t=\(Int(Date().timeIntervalSince1970))" }
                } catch {
                    // Printed, not just swallowed -- a missing bucket, an RLS policy
                    // blocking the upload, and a real network failure all land here
                    // identically otherwise, with no way to tell them apart.
                    print("EditProfileView.save avatar upload failed for path \(path): \(error)")
                    // avatars bucket not set up yet — skip avatar, continue saving other fields
                }
            }

            var update = ProfileUpdate(
                displayName: displayName.trimmingCharacters(in: .whitespacesAndNewlines),
                username:    trimmedUsername,
                bio:         bio.trimmingCharacters(in: .whitespacesAndNewlines),
                avatarUrl:   newAvatarUrl
            )
            // Only sent when edited, so a presenter whose profile fetch left
            // social_links out can't wipe them with an empty list.
            if normalizedLinks != (profile?.socialLinks ?? []) {
                update.socialLinks = .some(normalizedLinks.isEmpty ? nil : Array(normalizedLinks.prefix(SocialLinks.maxCount)))
            }

            try await supabase
                .from("profiles")
                .update(update)
                .eq("id", value: user.id)
                .execute()

            NotificationCenter.default.post(name: .sjProfileUpdated, object: nil)
            dismiss()
        } catch {
            errorMessage = String(localized: "Failed to save. Please try again.")
        }

        isSaving = false
    }
}

private struct ProfileUpdate: Encodable {
    let displayName: String
    let username: String
    let bio: String
    let avatarUrl: String?
    // nil = leave unchanged; .some(nil) = clear.
    var socialLinks: [String]??

    enum CodingKeys: String, CodingKey {
        case displayName = "display_name"
        case username, bio
        case avatarUrl   = "avatar_url"
        case socialLinks = "social_links"
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(displayName, forKey: .displayName)
        try c.encode(username, forKey: .username)
        try c.encode(bio, forKey: .bio)
        try c.encodeIfPresent(avatarUrl, forKey: .avatarUrl)
        if let socialLinks { try c.encode(socialLinks, forKey: .socialLinks) }
    }
}

private extension String {
    func ifEmpty(_ fallback: String) -> String { isEmpty ? fallback : self }
}

#if canImport(SwiftUI)
import SwiftUI

/// Native SwiftUI root view for MSync on iOS (consuming UniFFI `msync_uniffi` / `libmsync_ffi.a`).
/// Automatically blurs and locks protected/stealth profiles back to `default` when entering background.
public struct MSyncRootView: View {
    @Environment(\.scenePhase) private var scenePhase
    @State private var activeProfileId: String = "default"
    @State private var activeProfileName: String = "Main"
    @State private var activeSyncPrefix: String = "devices"
    @State private var searchQuery: String = ""
    @State private var showPrivacyCurtain: Bool = false

    public init() {}

    public var body: some View {
        ZStack {
            TabView {
                NavigationStack {
                    List {
                        Section("Canonical Library") {
                            TextField("Search titles or EN/ID/romaji tags…", text: $searchQuery)
                            Text("Sync Namespace: \(activeSyncPrefix)/")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .navigationTitle("MSync · \(activeProfileName)")
                }
                .tabItem { Label("Library", systemImage: "books.vertical") }

                NavigationStack {
                    VStack(spacing: 12) {
                        Text("CBZ / Loose Dual-Read & Companion Reader")
                            .font(.headline)
                        Text("Link `libmsync_uniffi.a` + `msync_uniffi.swift` from glc-works/msync-core Releases to inspect .cbz archives and .tachibk backups natively.")
                            .font(.footnote)
                            .multilineTextAlignment(.center)
                            .foregroundStyle(.secondary)
                            .padding(.horizontal)
                    }
                    .navigationTitle("Reader")
                }
                .tabItem { Label("Reader", systemImage: "book") }

                NavigationStack {
                    List {
                        Section("Multi-Profile Vault & MSE2 Sync") {
                            Button("Authenticate with Face ID / Touch ID") {
                                Task {
                                    _ = await BiometricAuth.authenticate()
                                }
                            }
                            if activeProfileId != "default" {
                                Button("Lock Vault to Main", role: .destructive) {
                                    lockToDefault()
                                }
                            }
                        }
                    }
                    .navigationTitle("Vault & Sync")
                }
                .tabItem { Label("Vault", systemImage: "lock.shield") }
            }

            if showPrivacyCurtain {
                Color.black.ignoresSafeArea()
                    .overlay(
                        VStack(spacing: 12) {
                            Image(systemName: "lock.fill").font(.largeTitle).foregroundStyle(.white)
                            Text("MSync Privacy Shield").foregroundStyle(.white)
                        }
                    )
            }
        }
        .onChange(of: scenePhase) { newPhase in
            switch newPhase {
            case .inactive, .background:
                if activeProfileId != "default" {
                    showPrivacyCurtain = true
                    lockToDefault()
                }
            case .active:
                showPrivacyCurtain = false
            @unknown default:
                break
            }
        }
    }

    private func lockToDefault() {
        activeProfileId = "default"
        activeProfileName = "Main"
        activeSyncPrefix = "devices"
    }
}
#endif

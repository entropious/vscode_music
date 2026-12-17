import SwiftUI

/// The sign-in over the player while the service has no token: a button that has the service open
/// the Yandex sign-in page in a browser window of its own, as VS Code does; the screen goes once
/// the service has the token.
struct SignInView: View {
    @Environment(PlayerModel.self) private var model

    var body: some View {
        ZStack {
            Color(red: 6 / 255, green: 7 / 255, blue: 10 / 255).opacity(0.9)
            VStack(spacing: 20) {
                if let glyph = resourceImage("glyph.svg") {
                    Image(nsImage: glyph).resizable().frame(width: 120, height: 120)
                }
                Text("Sign in to Yandex Music").font(Fonts.sans(44, .bold)).tracking(-0.9).padding(.top, 12)
                if model.signingIn {
                    Text("Sign in to Yandex in the browser window that opened.")
                        .font(Fonts.sans(22))
                        .foregroundStyle(.white.opacity(0.72))
                    action("Cancel", primary: false) { model.cancelSignIn() }
                        .padding(.top, 8)
                } else {
                    Text("The sign-in page opens in a browser window of its own, which remembers you next time.")
                        .font(Fonts.sans(22))
                        .lineSpacing(10)
                        .foregroundStyle(.white.opacity(0.72))
                    action("Sign in", primary: true) { model.signIn() }
                        .padding(.top, 8)
                }
            }
            .multilineTextAlignment(.center)
            .frame(maxWidth: 720)
            .padding(32)
        }
        .ignoresSafeArea()
    }

    private func action(_ title: String, primary: Bool, perform: @escaping () -> Void) -> some View {
        Button(action: perform) {
            Text(title)
                .font(Fonts.sans(20, .semibold))
                .foregroundStyle(primary ? Color.ink : .white)
                .padding(.horizontal, 28)
                .frame(height: 56)
                .chip(
                    Capsule(),
                    base: primary ? .accent : .white.opacity(0.08),
                    hover: primary ? .accent : .white.opacity(0.14),
                    border: primary ? nil : .white.opacity(0.16)
                )
        }
        .buttonStyle(PressStyle())
    }
}

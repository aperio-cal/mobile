//! Gathers the libraries the app is built from, with their licences, for the page "Über Aperio".

use std::env;

/// What npm installs to build, start or check the app, and the app does not run with. The
/// packages it does run with stand in the bundle Metro makes (`npx expo export`); what is asked
/// for by none of these is in the list.
const WITHOUT: &[&str] = &[
    "@aperio/locales",
    "@aperio/shared",
    "@bacons/apple-targets",
    "@expo/cli",
    "@expo/config",
    "@expo/config-plugins",
    "@expo/config-types",
    "@expo/devtools",
    "@expo/env",
    "@expo/fingerprint",
    "@expo/image-utils",
    "@expo/local-build-cache-provider",
    "@expo/log-box",
    "@expo/log-box-utils",
    "@expo/metro",
    "@expo/metro-config",
    "@expo/plist",
    "@expo/prebuild-config",
    "@expo/require-utils",
    "@react-native/codegen",
    "@react-native/community-cli-plugin",
    "@react-native/gradle-plugin",
    "@types/react",
    "ansi-regex",
    "babel-preset-expo",
    "expo-build-properties",
    "expo-dev-client",
    "expo-modules-autolinking",
    "expo-modules-cli",
    "expo-modules-macros",
    "flow-parser",
    "hermes-compiler",
    "loose-envify",
    "metro-source-map",
    "pretty-format",
    "react-devtools-core",
    "react-refresh",
    "semver",
    "sf-symbols-typescript",
    "tinyglobby",
    "type-fest",
    "ws",
    "xml2js",
    "yargs",
];

fn main() {
    let target = env::var("TARGET").expect("cargo says what it builds for");
    let mut list = licence_list::List::default();
    list.crates("Cargo.toml", &["cal-ffi"], &target);
    list.packages("..", WITHOUT);
    // What CocoaPods and Gradle link in. Gradle says it with
    // `./gradlew :app:dependencies --configuration releaseRuntimeClasspath`.
    let system = env::var("CARGO_CFG_TARGET_OS").expect("cargo says for which system it builds");
    if matches!(&*system, "android" | "ios") {
        list.named_in("licences/react-native.json");
        list.named_in(format!("licences/{system}.json"));
    }
    list.write();
}

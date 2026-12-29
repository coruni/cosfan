const {
  withAppBuildGradle,
  withMainApplication,
} = require("expo/config-plugins");
module.exports = function bundledDebug(config) {
  withAppBuildGradle(config, (c) => {
    const file = c.modResults;
    if (!file.contents.includes("debuggableVariants = []"))
      file.contents = file.contents.replace(
        "react {",
        "react {\n    debuggableVariants = []",
      );
    if (!file.contents.includes("CMAKE_OBJECT_PATH_MAX"))
      file.contents = file.contents.replace(
        "defaultConfig {",
        "defaultConfig {\n        externalNativeBuild.cmake.arguments '-DCMAKE_OBJECT_PATH_MAX=200'",
      );
    if (!file.contents.includes("shortenGesturePath"))
      file.contents += `
if (System.getProperty("os.name").startsWith("Windows")) {
    tasks.matching { it.name == "generateAutolinkingNewArchitectureFiles" }.configureEach {
        doLast("shortenGesturePath") {
            def cmake = layout.buildDirectory.file("generated/autolinking/src/main/jni/Android-autolinking.cmake").get().asFile
            cmake.text = cmake.text.replace("rngesturehandler_codegen_autolinked_build", "gh")
        }
    }
}
`;
    return c;
  });
  return withMainApplication(config, (c) => {
    const file = c.modResults;
    if (!file.contents.includes("useDevSupport = false"))
      file.contents = file.contents.replace(
        "context = applicationContext,",
        "context = applicationContext,\n      useDevSupport = false,",
      );
    return c;
  });
};

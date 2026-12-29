const {withAppBuildGradle,withMainApplication}=require("expo/config-plugins");
module.exports = function bundledDebug(config) {
  withAppBuildGradle(config, c=>{
    const file=c.modResults;
    if(!file.contents.includes("debuggableVariants = []"))
      file.contents=file.contents.replace("react {","react {\n    debuggableVariants = []");
    return c;
  });
  return withMainApplication(config,c=>{
    const file=c.modResults;
    if(!file.contents.includes("useDevSupport = false"))
      file.contents=file.contents.replace("context = applicationContext,", "context = applicationContext,\n      useDevSupport = false,");
    return c;
  });
};

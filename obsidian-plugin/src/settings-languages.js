import settingsEn from "./settings-lang-en";
import settingsRu from "./settings-lang-ru";
import settingsEs from "./settings-lang-es";
import settingsZh from "./settings-lang-zh-CN";
import settingsDe from "./settings-lang-de";
import settingsFr from "./settings-lang-fr";
import settingsJa from "./settings-lang-ja";
import settingsPt from "./settings-lang-pt-BR";

// The resolver also runs outside Obsidian, so keep this module independent of its API.
export const SETTINGS = {
  ru: settingsRu, en: settingsEn, es: settingsEs, "zh-CN": settingsZh,
  de: settingsDe, fr: settingsFr, ja: settingsJa, "pt-BR": settingsPt,
};

export const LANGUAGE_NAMES = {
  ru: "Русский", en: "English", es: "Español", "zh-CN": "简体中文",
  de: "Deutsch", fr: "Français", ja: "日本語", "pt-BR": "Português (Brasil)",
};

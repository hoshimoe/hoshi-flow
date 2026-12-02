import { describe, expect, it } from "vitest";
import {
  detectInitialLocale,
  I18N_DICTIONARIES,
  normalizeLocale,
  SUPPORTED_LOCALES,
  t,
  type I18nKey,
} from "../src/ui/i18n.js";
import { icon, ICON_NAMES } from "../src/ui/icons.js";

describe("UI i18n and inline SVG icon system", () => {
  it("keeps 100% key parity and non-empty translations across zh-TW, zh-CN, en, and ja", () => {
    const baseKeys = Object.keys(I18N_DICTIONARIES["zh-TW"]).sort();
    expect(baseKeys.length).toBeGreaterThan(60);

    for (const loc of SUPPORTED_LOCALES) {
      const dict = I18N_DICTIONARIES[loc.code];
      expect(dict).toBeDefined();
      const keys = Object.keys(dict).sort();
      expect(keys).toEqual(baseKeys);
      for (const k of keys as I18nKey[]) {
        expect(dict[k].trim().length, `empty translation for ${loc.code}.${k}`).toBeGreaterThan(0);
      }
    }
  });

  it("interpolates placeholders and normalizes/detects locales accurately", () => {
    expect(t("zh-TW", "toastArchived", { id: "a1b2c3d4" })).toContain("a1b2c3d4");
    expect(t("zh-CN", "toastModelEffortSaved", { model: "gpt-6-astra", effort: "xhigh" })).toContain("xhigh");
    expect(t("en", "settingsModelsCount", { count: 10 })).toBe("10 models");
    expect(t("ja", "agyMsgCount", { count: 42 })).toBe("42 件");

    expect(normalizeLocale("zh-Hant-TW")).toBe("zh-TW");
    expect(normalizeLocale("zh_HK")).toBe("zh-TW");
    expect(normalizeLocale("zh-CN")).toBe("zh-CN");
    expect(normalizeLocale("zh-Hans-SG")).toBe("zh-CN");
    expect(normalizeLocale("en-US")).toBe("en");
    expect(normalizeLocale("ja-JP")).toBe("ja");

    expect(detectInitialLocale("ja", "en-US")).toBe("ja");
    expect(detectInitialLocale(undefined, "en-GB")).toBe("en");
    expect(detectInitialLocale(null, "zh-Hans")).toBe("zh-CN");
  });

  it("renders valid CSP-safe inline SVG markup for every declared icon", () => {
    expect(ICON_NAMES.length).toBeGreaterThan(25);
    for (const name of ICON_NAMES) {
      const markup = icon(name, 16);
      expect(markup.startsWith("<svg"), `icon ${name} must start with <svg`).toBe(true);
      expect(markup.trimEnd().endsWith("</svg>"), `icon ${name} must end with </svg>`).toBe(true);
      const withoutXmlns = markup.replaceAll('xmlns="http://www.w3.org/2000/svg"', "");
      expect(withoutXmlns).not.toMatch(/<script|https?:\/\//i);
    }
  });
});

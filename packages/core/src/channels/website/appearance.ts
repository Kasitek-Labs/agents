import { z } from "zod";

const avatarUrl = z.string().trim().max(2048).refine((value) => {
  if (!value) return true;
  try {
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}, "Use an HTTPS avatar URL or a local development URL");

const accent = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const title = z.string().trim().min(1).max(80);
const subtitle = z.string().trim().max(120);
const theme = z.enum(["light", "dark"]);
const greeting = z.string().trim().max(240);
const launcherLabel = z.string().trim().min(1).max(32);
const position = z.enum(["bottom-right", "bottom-left"]);
const quickReplies = z.array(z.string().trim().min(1).max(120)).max(5);
const launcherSize = z.number().int().min(44).max(96);
const windowWidth = z.number().int().min(300).max(600);
const windowHeight = z.number().int().min(360).max(800);
const borderRadius = z.number().int().min(0).max(28);
const launcherOffset = z.number().int().min(8).max(48);
const showBranding = z.boolean();

export const websiteAppearanceSchema = z.strictObject({
  accent: accent.default("#3730a3"),
  title: title.default("Assistant"),
  subtitle: subtitle.default(""),
  theme: theme.default("light"),
  greeting: greeting.default("How can we help?"),
  launcherLabel: launcherLabel.default("Chat"),
  position: position.default("bottom-right"),
  quickReplies: quickReplies.default([]),
  avatarUrl: avatarUrl.default(""),
  launcherSize: launcherSize.default(56),
  windowWidth: windowWidth.default(390),
  windowHeight: windowHeight.default(620),
  borderRadius: borderRadius.default(16),
  launcherOffset: launcherOffset.default(16),
  showBranding: showBranding.default(true),
});

export type WebsiteAppearance = z.infer<typeof websiteAppearanceSchema>;

/** Partial update shape for PATCH: fields stay optional and receive no defaults. */
export const websiteAppearancePatchSchema = z.strictObject({
  accent: accent.optional(),
  title: title.optional(),
  subtitle: subtitle.optional(),
  theme: theme.optional(),
  greeting: greeting.optional(),
  launcherLabel: launcherLabel.optional(),
  position: position.optional(),
  quickReplies: quickReplies.optional(),
  avatarUrl: avatarUrl.optional(),
  launcherSize: launcherSize.optional(),
  windowWidth: windowWidth.optional(),
  windowHeight: windowHeight.optional(),
  borderRadius: borderRadius.optional(),
  launcherOffset: launcherOffset.optional(),
  showBranding: showBranding.optional(),
});

export type WebsiteAppearancePatch = z.infer<typeof websiteAppearancePatchSchema>;

export const defaultWebsiteAppearance: WebsiteAppearance = websiteAppearanceSchema.parse({});

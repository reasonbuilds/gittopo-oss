import manifest from "../package.json" with { type: "json" };

export const ACTION_USER_AGENT = `gittopo-action/${manifest.version}`;

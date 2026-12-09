import type { ExternalSdkDefinition } from "./types.js";

export const EXTERNAL_SDK_REGISTRY: ReadonlyArray<ExternalSdkDefinition> = [
  // Payments & Billing
  {
    id: "sdk:stripe",
    label: "Stripe",
    category: "payments",
    packages: ["stripe", "@stripe/stripe-js", "@stripe/react-stripe-js"],
  },
  {
    id: "sdk:lemonsqueezy",
    label: "Lemon Squeezy",
    category: "payments",
    packages: ["@lemonsqueezy/lemonsqueezy.js"],
  },
  {
    id: "sdk:paddle",
    label: "Paddle",
    category: "payments",
    packages: ["@paddle/paddle-node-sdk", "@paddle/paddle-js"],
  },
  {
    id: "sdk:polar",
    label: "Polar",
    category: "payments",
    packages: ["@polar-sh/sdk", "@polar-sh/nextjs"],
  },

  // Auth & Identity
  {
    id: "sdk:clerk",
    label: "Clerk",
    category: "auth",
    packages: ["@clerk/nextjs", "@clerk/backend", "@clerk/react", "@clerk/clerk-sdk-node"],
    prefixes: ["@clerk/"],
  },
  {
    id: "sdk:auth0",
    label: "Auth0",
    category: "auth",
    packages: ["auth0", "@auth0/nextjs-auth0", "@auth0/auth0-react"],
    prefixes: ["@auth0/"],
  },
  {
    id: "sdk:better-auth",
    label: "Better Auth",
    category: "auth",
    packages: ["better-auth"],
    prefixes: ["@better-auth/"],
  },
  {
    id: "sdk:next-auth",
    label: "Auth.js / NextAuth",
    category: "auth",
    packages: ["next-auth", "@auth/core"],
    prefixes: ["@auth/"],
  },
  {
    id: "sdk:workos",
    label: "WorkOS",
    category: "auth",
    packages: ["@workos-inc/node", "@workos-inc/authkit-nextjs"],
    prefixes: ["@workos-inc/"],
  },
  {
    id: "sdk:stytch",
    label: "Stytch",
    category: "auth",
    packages: ["stytch", "@stytch/nextjs"],
    prefixes: ["@stytch/"],
  },

  // AI & LLM
  {
    id: "sdk:openai",
    label: "OpenAI",
    category: "ai",
    packages: ["openai", "@ai-sdk/openai"],
  },
  {
    id: "sdk:anthropic",
    label: "Anthropic",
    category: "ai",
    packages: ["@anthropic-ai/sdk", "@ai-sdk/anthropic"],
  },
  {
    id: "sdk:google-genai",
    label: "Google GenAI",
    category: "ai",
    packages: ["@google/genai", "@google/generative-ai", "@ai-sdk/google"],
  },
  {
    id: "sdk:vercel-ai",
    label: "Vercel AI SDK",
    category: "ai",
    packages: ["ai"],
    prefixes: ["@ai-sdk/"],
  },
  {
    id: "sdk:langchain",
    label: "LangChain",
    category: "ai",
    packages: ["langchain"],
    prefixes: ["@langchain/"],
  },
  {
    id: "sdk:mastra",
    label: "Mastra",
    category: "ai",
    packages: ["@mastra/core"],
    prefixes: ["@mastra/"],
  },
  {
    id: "sdk:replicate",
    label: "Replicate",
    category: "ai",
    packages: ["replicate"],
  },
  {
    id: "sdk:groq",
    label: "Groq",
    category: "ai",
    packages: ["groq-sdk", "@ai-sdk/groq"],
  },
  {
    id: "sdk:cohere",
    label: "Cohere",
    category: "ai",
    packages: ["cohere-ai", "@ai-sdk/cohere"],
  },
  {
    id: "sdk:mistral",
    label: "Mistral AI",
    category: "ai",
    packages: ["@mistralai/mistralai", "@ai-sdk/mistral"],
  },
  {
    id: "sdk:ollama",
    label: "Ollama",
    category: "ai",
    packages: ["ollama", "ollama-ai-provider"],
  },
  {
    id: "sdk:together-ai",
    label: "Together AI",
    category: "ai",
    packages: ["together-ai", "@ai-sdk/togetherai"],
  },
  {
    id: "sdk:openrouter",
    label: "OpenRouter",
    category: "ai",
    packages: ["@openrouter/sdk", "@openrouter/ai-sdk-provider"],
  },
  {
    id: "sdk:aws-bedrock",
    label: "AWS Bedrock",
    category: "ai",
    packages: [
      "@aws-sdk/client-bedrock-runtime",
      "@aws-sdk/client-bedrock",
      "@ai-sdk/amazon-bedrock",
    ],
  },
  {
    id: "sdk:pinecone",
    label: "Pinecone",
    category: "ai",
    packages: ["@pinecone-database/pinecone"],
  },
  {
    id: "sdk:qdrant",
    label: "Qdrant",
    category: "ai",
    packages: ["@qdrant/js-client-rest"],
  },

  // Databases & ORMs
  {
    id: "sdk:supabase",
    label: "Supabase",
    category: "database",
    packages: ["@supabase/supabase-js", "@supabase/ssr"],
    prefixes: ["@supabase/"],
  },
  {
    id: "sdk:prisma",
    label: "Prisma",
    category: "database",
    packages: ["@prisma/client", "@prisma/extension-accelerate"],
    prefixes: ["@prisma/adapter-"],
  },
  {
    id: "sdk:drizzle",
    label: "Drizzle ORM",
    category: "database",
    packages: ["drizzle-orm"],
  },
  {
    id: "sdk:neon",
    label: "Neon",
    category: "database",
    packages: ["@neondatabase/serverless"],
  },
  {
    id: "sdk:planetscale",
    label: "PlanetScale",
    category: "database",
    packages: ["@planetscale/database"],
  },
  {
    id: "sdk:turso",
    label: "Turso / LibSQL",
    category: "database",
    packages: ["@libsql/client"],
  },
  {
    id: "sdk:postgres",
    label: "PostgreSQL",
    category: "database",
    packages: ["pg", "postgres", "@vercel/postgres"],
  },
  {
    id: "sdk:mysql",
    label: "MySQL",
    category: "database",
    packages: ["mysql2"],
  },
  {
    id: "sdk:mongodb",
    label: "MongoDB",
    category: "database",
    packages: ["mongodb", "mongoose"],
  },
  {
    id: "sdk:kysely",
    label: "Kysely",
    category: "database",
    packages: ["kysely"],
  },
  {
    id: "sdk:typeorm",
    label: "TypeORM",
    category: "database",
    packages: ["typeorm"],
  },
  {
    id: "sdk:knex",
    label: "Knex",
    category: "database",
    packages: ["knex"],
  },
  {
    id: "sdk:sqlite",
    label: "SQLite",
    category: "database",
    packages: ["better-sqlite3", "sqlite3", "sqlite"],
  },
  {
    id: "sdk:sequelize",
    label: "Sequelize",
    category: "database",
    packages: ["sequelize"],
  },
  {
    id: "sdk:mssql",
    label: "SQL Server",
    category: "database",
    packages: ["mssql", "tedious"],
  },
  {
    id: "sdk:oracle",
    label: "Oracle Database",
    category: "database",
    packages: ["oracledb"],
  },
  {
    id: "sdk:clickhouse",
    label: "ClickHouse",
    category: "database",
    packages: ["@clickhouse/client"],
  },
  {
    id: "sdk:convex",
    label: "Convex",
    category: "database",
    packages: ["convex"],
  },
  {
    id: "sdk:firebase",
    label: "Firebase",
    category: "database",
    packages: ["firebase"],
    prefixes: ["@firebase/"],
  },
  {
    id: "sdk:firebase-admin",
    label: "Firebase Admin",
    category: "database",
    packages: ["firebase-admin"],
  },

  // Caching, Queues & Workflows
  {
    id: "sdk:upstash-redis",
    label: "Upstash Redis",
    category: "cache",
    packages: ["@upstash/redis", "@upstash/ratelimit"],
  },
  {
    id: "sdk:upstash-qstash",
    label: "Upstash QStash",
    category: "queue",
    packages: ["@upstash/qstash"],
  },
  {
    id: "sdk:redis",
    label: "Redis",
    category: "cache",
    packages: ["redis", "ioredis", "@vercel/kv"],
  },
  {
    id: "sdk:bullmq",
    label: "BullMQ",
    category: "queue",
    packages: ["bullmq"],
  },
  {
    id: "sdk:kafka",
    label: "Kafka",
    category: "queue",
    packages: ["kafkajs"],
  },
  {
    id: "sdk:amqp",
    label: "RabbitMQ (AMQP)",
    category: "queue",
    packages: ["amqplib"],
  },
  {
    id: "sdk:inngest",
    label: "Inngest",
    category: "workflow",
    packages: ["inngest"],
  },
  {
    id: "sdk:trigger-dev",
    label: "Trigger.dev",
    category: "workflow",
    packages: ["@trigger.dev/sdk"],
    prefixes: ["@trigger.dev/"],
  },
  {
    id: "sdk:temporal",
    label: "Temporal",
    category: "workflow",
    packages: ["@temporalio/client", "@temporalio/worker", "@temporalio/workflow"],
    prefixes: ["@temporalio/"],
  },
  {
    id: "sdk:vercel-workflow",
    label: "Vercel Workflow",
    category: "workflow",
    packages: ["workflow", "@vercel/queue"],
  },

  // Email & Messaging
  {
    id: "sdk:resend",
    label: "Resend",
    category: "messaging",
    packages: ["resend"],
  },
  {
    id: "sdk:sendgrid",
    label: "SendGrid",
    category: "messaging",
    packages: ["@sendgrid/mail"],
  },
  {
    id: "sdk:postmark",
    label: "Postmark",
    category: "messaging",
    packages: ["postmark"],
  },
  {
    id: "sdk:nodemailer",
    label: "Nodemailer",
    category: "messaging",
    packages: ["nodemailer"],
  },
  {
    id: "sdk:twilio",
    label: "Twilio",
    category: "messaging",
    packages: ["twilio"],
  },
  {
    id: "sdk:slack",
    label: "Slack",
    category: "messaging",
    packages: ["@slack/web-api", "@slack/bolt"],
    prefixes: ["@slack/"],
  },
  {
    id: "sdk:discord",
    label: "Discord",
    category: "messaging",
    packages: ["discord.js"],
  },
  {
    id: "sdk:pusher",
    label: "Pusher",
    category: "realtime",
    packages: ["pusher", "pusher-js"],
  },
  {
    id: "sdk:ably",
    label: "Ably",
    category: "realtime",
    packages: ["ably"],
  },
  {
    id: "sdk:liveblocks",
    label: "Liveblocks",
    category: "realtime",
    packages: ["@liveblocks/client", "@liveblocks/node", "@liveblocks/react"],
    prefixes: ["@liveblocks/"],
  },

  // Observability & Analytics
  {
    id: "sdk:sentry",
    label: "Sentry",
    category: "observability",
    packages: ["@sentry/nextjs", "@sentry/node", "@sentry/react", "@sentry/core"],
    prefixes: ["@sentry/"],
  },
  {
    id: "sdk:posthog",
    label: "PostHog",
    category: "analytics",
    packages: ["posthog-js", "posthog-node"],
  },
  {
    id: "sdk:mixpanel",
    label: "Mixpanel",
    category: "analytics",
    packages: ["mixpanel", "mixpanel-browser"],
  },
  {
    id: "sdk:segment",
    label: "Segment",
    category: "analytics",
    packages: ["@segment/analytics-node", "@segment/analytics-next"],
  },
  {
    id: "sdk:datadog",
    label: "Datadog",
    category: "observability",
    packages: ["dd-trace"],
    prefixes: ["@datadog/"],
  },
  {
    id: "sdk:opentelemetry",
    label: "OpenTelemetry",
    category: "observability",
    packages: ["@vercel/otel"],
    prefixes: ["@opentelemetry/"],
  },
  {
    id: "sdk:launchdarkly",
    label: "LaunchDarkly",
    category: "feature_flags",
    packages: ["@launchdarkly/node-server-sdk", "launchdarkly-js-client-sdk"],
    prefixes: ["@launchdarkly/"],
  },
  {
    id: "sdk:statsig",
    label: "Statsig",
    category: "feature_flags",
    packages: ["statsig-node", "statsig-js", "@statsig/js-client"],
    prefixes: ["@statsig/"],
  },

  // Cloud Providers, Storage & Media
  {
    id: "sdk:aws",
    label: "AWS SDK",
    category: "cloud",
    packages: ["aws-sdk"],
    prefixes: ["@aws-sdk/"],
  },
  {
    id: "sdk:google-cloud",
    label: "Google Cloud",
    category: "cloud",
    packages: [],
    prefixes: ["@google-cloud/"],
  },
  {
    id: "sdk:azure",
    label: "Azure SDK",
    category: "cloud",
    packages: [],
    prefixes: ["@azure/"],
  },
  {
    id: "sdk:cloudflare",
    label: "Cloudflare",
    category: "cloud",
    packages: ["cloudflare"],
    prefixes: ["@cloudflare/"],
  },
  {
    id: "sdk:vercel-blob",
    label: "Vercel Blob",
    category: "storage",
    packages: ["@vercel/blob"],
  },
  {
    id: "sdk:cloudinary",
    label: "Cloudinary",
    category: "media",
    packages: ["cloudinary"],
  },
  {
    id: "sdk:uploadthing",
    label: "UploadThing",
    category: "storage",
    packages: ["uploadthing"],
    prefixes: ["@uploadthing/"],
  },

  // Search, CMS & Dev Platforms
  {
    id: "sdk:algolia",
    label: "Algolia",
    category: "search",
    packages: ["algoliasearch"],
    prefixes: ["@algolia/"],
  },
  {
    id: "sdk:meilisearch",
    label: "Meilisearch",
    category: "search",
    packages: ["meilisearch"],
  },
  {
    id: "sdk:elasticsearch",
    label: "Elasticsearch",
    category: "search",
    packages: ["@elastic/elasticsearch"],
  },
  {
    id: "sdk:sanity",
    label: "Sanity",
    category: "cms",
    packages: ["@sanity/client", "next-sanity"],
  },
  {
    id: "sdk:contentful",
    label: "Contentful",
    category: "cms",
    packages: ["contentful"],
  },
  {
    id: "sdk:github",
    label: "GitHub / Octokit",
    category: "devtools",
    packages: ["octokit"],
    prefixes: ["@octokit/"],
  },
  {
    id: "sdk:linear",
    label: "Linear",
    category: "devtools",
    packages: ["@linear/sdk"],
  },
];

const EXACT_PACKAGE_MAP = new Map<string, ExternalSdkDefinition>();
const PREFIX_RULES: Array<{ prefix: string; def: ExternalSdkDefinition }> = [];

for (const def of EXTERNAL_SDK_REGISTRY) {
  for (const pkg of def.packages) {
    EXACT_PACKAGE_MAP.set(pkg, def);
  }
  if (def.prefixes) {
    for (const prefix of def.prefixes) {
      PREFIX_RULES.push({ prefix, def });
    }
  }
}

function isPackageNamePart(part: string | undefined): boolean {
  return (
    !!part && !part.startsWith(".") && !part.startsWith("_") && /^[a-zA-Z0-9._~-]+$/.test(part)
  );
}

/**
 * True when the specifier names an outside package. Path aliases such as `$app`, `~` and `@/`
 * are not package names, even when they do not resolve to a file.
 */
export function isOutsidePackageSpecifier(specifier: string): boolean {
  if (specifier.startsWith("$") || specifier.startsWith("~") || specifier.startsWith("@/")) {
    return false;
  }
  const name = extractPackageName(specifier);
  if (!name) return false;
  if (name.startsWith("@")) {
    const slash = name.indexOf("/");
    return isPackageNamePart(name.slice(1, slash)) && isPackageNamePart(name.slice(slash + 1));
  }
  return isPackageNamePart(name);
}

export function extractPackageName(specifier: string): string | null {
  if (
    !specifier ||
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("#") ||
    specifier.startsWith("node:") ||
    specifier.startsWith("http://") ||
    specifier.startsWith("https://")
  ) {
    return null;
  }

  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    if (parts.length < 2 || !parts[0] || !parts[1]) {
      return null;
    }
    return `${parts[0]}/${parts[1]}`;
  }

  const slashIdx = specifier.indexOf("/");
  return slashIdx === -1 ? specifier : specifier.slice(0, slashIdx);
}

export function matchExternalSdk(specifier: string): ExternalSdkDefinition | null {
  const pkgName = extractPackageName(specifier);
  if (!pkgName) {
    return null;
  }

  const exact = EXACT_PACKAGE_MAP.get(pkgName);
  if (exact) {
    return exact;
  }

  for (const rule of PREFIX_RULES) {
    if (pkgName.startsWith(rule.prefix)) {
      return rule.def;
    }
  }

  return null;
}

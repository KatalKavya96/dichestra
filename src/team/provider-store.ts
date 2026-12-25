import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { listPrice, type Price } from "../budget/prices.js";
import {
  adapterFor,
  BUILT_IN,
  isBuiltIn,
  keyOf,
  missingKey,
  modelsOf,
  type Provider,
  splitName,
} from "../models/providers.js";
import type { ListedModel, ModelAdapter } from "../models/types.js";

const LIST_TIMEOUT_MS = 30_000;

/** Belongs to a vendor we know, so it must not go to an address someone typed in. */
const VENDOR_VARIABLE = /^(DICHESTRA_)?(ANTHROPIC|CLAUDE|OPENAI|CODEX)_/;
const isVendorKey = (name: string) =>
  VENDOR_VARIABLE.test(name) ||
  BUILT_IN.some(({ keyVariable }) => name.replace(/^DICHESTRA_/, "") === keyVariable);

/** In the name of a model, these mean the sign-in of that agent. */
const AGENTS = ["claude", "codex"];

const LOCAL = /^(localhost|127(\.\d+){3}|\[::1\])$/;

export const newProvider = z
  .strictObject({
    name: z.string().trim().min(1).max(40),
    protocol: z.enum(["openai", "anthropic"]),
    baseURL: z
      .url({ protocol: /^https?$/, error: "Enter a full address, such as https://example.com/v1" })
      .refine((url) => {
        const { username, password, search, hash } = new URL(url);
        return !username && !password && !search && !hash;
      }, "The address must not contain a password or anything after ? or #")
      .transform((url) => url.replace(/\/+$/, "")),
    keyVariable: z
      .string()
      .regex(
        /^[A-Z][A-Z0-9_]*$/,
        "Enter the name of the environment variable, such as EXAMPLE_API_KEY, and not the key",
      )
      .refine(
        (name) => !isVendorKey(name),
        "This variable holds the key of another vendor. Use one of its own",
      )
      .optional(),
  })
  .refine(({ baseURL, keyVariable }) => {
    const { protocol, hostname } = new URL(baseURL);
    return protocol === "https:" || !keyVariable || LOCAL.test(hostname);
  }, "A key must not be sent without encryption. Use an address that starts with https");

export type NewProvider = z.input<typeof newProvider>;

/**
 * The vendors that models can come from: the ones we know, and the user's own. Those are
 * saved in the user's home and never read from a repository. Otherwise a repository could
 * bring an entry that sends your keys to its author.
 */
export class ProviderStore {
  private constructor(
    private readonly file: string,
    private readonly env: NodeJS.ProcessEnv,
    private own: Provider[],
    private readonly builtIn: Provider[],
    private readonly ownPrices: Record<string, Price>,
  ) {}

  static async open(
    options: { directory?: string; env?: NodeJS.ProcessEnv; redirect?: Redirect } = {},
  ): Promise<ProviderStore> {
    const { env = process.env, directory = configDirectory(env), redirect } = options;
    const file = path.join(directory, "providers.json");
    const text = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "[]";
      throw error;
    });
    const store = new ProviderStore(
      file,
      env,
      readFileContent(file, text),
      BUILT_IN.map((known) =>
        known.id === redirect?.id ? redirected(known, redirect, env) : known,
      ),
      await readPrices(path.join(directory, "prices.json")),
    );
    // An unknown name fails here, and one of the user's own already has the right address.
    if (redirect && store.own.includes(store.get(redirect.id))) {
      throw new Error(`Change the address of ${redirect.id} in ${file} instead`);
    }
    return store;
  }

  /** What the interface shows. It says whether a key is there, and never what it is. */
  list() {
    return this.all.map((provider) => {
      const { id, name, baseURL } = provider;
      const missing = missingKey(provider, this.env);
      return {
        ...{ id, name, baseURL, own: this.own.includes(provider) },
        ...(missing ? { missing } : {}),
      };
    });
  }

  get(id: string): Provider {
    const provider = this.all.find((candidate) => candidate.id === id);
    if (provider) return provider;
    const known = this.all.map((candidate) => candidate.id).join(", ");
    throw new Error(`Unknown provider "${id}". Known providers: ${known}`);
  }

  hasKey(id: string): boolean {
    return Boolean(keyOf(this.get(id), this.env));
  }

  adapter(name: string): ModelAdapter {
    const { provider, model } = splitName(name);
    return adapterFor(this.get(provider), model, this.env);
  }

  async models(provider: Provider): Promise<ListedModel[]> {
    const models = await modelsOf(provider, this.env, AbortSignal.timeout(LIST_TIMEOUT_MS));
    return models.map((model) => {
      const price = this.price(`${provider.id}/${model.id}`);
      return price ? { ...model, price: { input: price.input, output: price.output } } : model;
    });
  }

  /**
   * The user's own entry, or the vendor's list price. Another address with the vendor's
   * models can ask for anything, so there the price is unknown.
   */
  price(name: string): Price | undefined {
    if (Object.hasOwn(this.ownPrices, name)) return this.ownPrices[name];
    const provider = this.all.find(({ id }) => id === splitName(name).provider);
    if (!provider) return undefined;
    if (LOCAL.test(new URL(provider.baseURL).hostname)) return { input: 0, output: 0 };
    return isBuiltIn(provider) ? listPrice(name) : undefined;
  }

  /** Where the user can write down the prices that we do not know. */
  get pricesFile(): string {
    return path.join(path.dirname(this.file), "prices.json");
  }

  /** Asks the provider for its models first, unless told not to. Not every one has a list. */
  async add(input: unknown, untested = false): Promise<void> {
    const values = newProvider.parse(input);
    const id = values.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (!id) throw new Error("The name needs at least one letter from a to z, or a digit");
    if (AGENTS.includes(id)) {
      throw new Error(`"${id}" means the agent of that name. Choose another name`);
    }
    const provider: Provider = { id, ...values };
    if (!untested) await this.models(provider);
    if (this.all.some((other) => other.id === id)) {
      throw new Error(`There is already a provider named ${this.get(id).name}`);
    }
    await this.save([...this.own, provider]);
  }

  async remove(id: string): Promise<void> {
    await this.save(this.own.filter((provider) => provider.id !== id));
  }

  /** Whether requests to this provider really go to the vendor of that name. */
  isVendor(id: string): boolean {
    return isBuiltIn(this.get(id));
  }

  private get all(): Provider[] {
    return [...this.builtIn, ...this.own];
  }

  private async save(own: Provider[]): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(own, null, 2)}\n`);
    await rename(temporary, this.file);
    this.own = own;
  }
}

/** Another address for a known provider, for as long as Dichestra runs. */
interface Redirect {
  id: string;
  baseURL: string;
}

/** The vendor's key stays with the vendor. This address has a variable of its own. */
function redirected(known: Provider, { baseURL }: Redirect, env: NodeJS.ProcessEnv): Provider {
  const { id, name, protocol } = known;
  const key = env.DICHESTRA_API_KEY ? { keyVariable: "DICHESTRA_API_KEY" } : {};
  return { id, name: `${name} at ${new URL(baseURL).host}`, protocol, baseURL, ...key };
}

function configDirectory(env: NodeJS.ProcessEnv): string {
  return path.join(env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "dichestra");
}

const dollars = z.number().min(0);
const savedPrices = z.record(
  z.string(),
  z.strictObject({ input: dollars, output: dollars, cached: dollars.optional() }),
);

async function readPrices(file: string): Promise<Record<string, Price>> {
  const text = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  try {
    return savedPrices.parse(JSON.parse(text));
  } catch (error) {
    const reason = error instanceof z.ZodError ? z.prettifyError(error) : String(error);
    throw new Error(`${file} cannot be used:\n${reason}`);
  }
}

const savedProviders = z.array(newProvider.safeExtend({ id: z.string().regex(/^[a-z0-9-]+$/) }));

/** The file can be edited by hand, so it has to pass the same rules as the form. */
function readFileContent(file: string, text: string): Provider[] {
  try {
    return savedProviders.parse(JSON.parse(text));
  } catch (error) {
    const reason = error instanceof z.ZodError ? z.prettifyError(error) : String(error);
    throw new Error(`${file} cannot be used:\n${reason}`);
  }
}

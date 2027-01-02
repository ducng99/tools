import { Wllama } from "@wllama/wllama";
import wllamaWasmUrl from "@wllama/wllama/esm/wasm/wllama.wasm?url";
import { parseModelSpec } from "./model-spec";
import { TRANSLATE_CHAT_TEMPLATE } from "./translate-chat-template";

const MAX_NEW_TOKENS = 1024;

export interface TranslateWorkerInitRequest {
    type: "init";
    modelSpec: string;
}

export interface TranslateWorkerRunRequest {
    type: "translate";
    modelSpec: string;
    text: string;
    sourceLang: string;
    targetLang: string;
}

export type TranslateWorkerRequest = TranslateWorkerInitRequest | TranslateWorkerRunRequest;

export interface DownloadProgress {
    loaded: number;
    total: number;
}

export type TranslateWorkerResponse =
    | { type: "progress"; progress: DownloadProgress }
    | { type: "status"; message: string }
    | { type: "ready" }
    | { type: "result"; text: string }
    | { type: "error"; message: string };

let loaded: { spec: string; wllama: Wllama } | null = null;
let loading: { spec: string; promise: Promise<Wllama> } | null = null;

const SPLIT_SUFFIX_RE = /-\d{5}-of-\d{5}\.gguf$/i;
const FIRST_SPLIT_SUFFIX_RE = /-00001-of-\d{5}\.gguf$/i;

function ggufFileForQuant(files: Array<string>, quant: string): string | null {
    const escaped = quant.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const quantRe = new RegExp(`(^|[._-])${escaped}([._-]\\d{5}-of-\\d{5})?\\.gguf$`, "i");
    const matches = files.filter(file =>
        !/mmproj/i.test(file) && quantRe.test(file));
    if (matches.length === 0) {
        return null;
    }
    // Prefer single-file GGUFs; shorter names win over tagged variants (e.g. imatrix `i1-`) when both match the quant.
    const single = matches.filter(file => !SPLIT_SUFFIX_RE.test(file));
    if (single.length > 0) {
        single.sort((a, b) => a.length - b.length || a.localeCompare(b));
        return single[0];
    }
    return matches.find(file => FIRST_SPLIT_SUFFIX_RE.test(file)) ?? matches[0];
}

async function resolveModelFile(repo: string, quant: string): Promise<string> {
    const response = await fetch(`https://huggingface.co/api/models/${repo}`);
    if (!response.ok) {
        throw new Error(response.status === 404
            ? `Model repo not found: ${repo}`
            : `Failed to list files in ${repo} (HTTP ${response.status})`);
    }
    const data = await response.json() as { siblings?: Array<{ rfilename?: string }> };
    const files = (data.siblings ?? [])
        .map(sibling => sibling.rfilename)
        .filter((name): name is string => typeof name === "string");
    const file = ggufFileForQuant(files, quant);
    if (!file) {
        throw new Error(`No GGUF file for quant "${quant}" found in ${repo}.`);
    }
    return file;
}

async function unloadModel() {
    if (loaded) {
        const previous = loaded;
        loaded = null;
        try {
            await previous.wllama.exit();
        }
        catch {
            // Best effort; the worker is torn down by the caller when switching models.
        }
    }
}

function loadModel(modelSpec: string): Promise<Wllama> {
    if (loaded?.spec === modelSpec) {
        return Promise.resolve(loaded.wllama);
    }
    if (loading?.spec === modelSpec) {
        return loading.promise;
    }

    const promise = (async () => {
        await unloadModel();

        const { repo, quant } = parseModelSpec(modelSpec);
        postMessage({ type: "status", message: `Resolving ${repo} (${quant})…` } satisfies TranslateWorkerResponse);
        const file = await resolveModelFile(repo, quant);

        postMessage({ type: "status", message: `Loading ${repo} · ${file}` } satisfies TranslateWorkerResponse);

        const wllama = new Wllama({ default: wllamaWasmUrl });
        await wllama.loadModelFromHF(
            { repo, file },
            {
                // The model's own template reads the language codes from the
                // message content parts, which llama.cpp drops when parsing
                // messages; this copy reads them from chat_template_kwargs.
                chat_template: TRANSLATE_CHAT_TEMPLATE,
                progressCallback: ({ loaded: loadedBytes, total }) => {
                    postMessage({ type: "progress", progress: { loaded: loadedBytes, total } } satisfies TranslateWorkerResponse);
                },
            },
        );

        loaded = { spec: modelSpec, wllama };
        postMessage({ type: "ready" } satisfies TranslateWorkerResponse);
        return wllama;
    })();

    loading = { spec: modelSpec, promise };
    promise.catch(() => {}).finally(() => {
        if (loading?.spec === modelSpec) {
            loading = null;
        }
    });
    return promise;
}

async function runTranslation(modelSpec: string, text: string, sourceLang: string, targetLang: string) {
    const wllama = await loadModel(modelSpec);

    postMessage({ type: "status", message: "Translating on-device…" } satisfies TranslateWorkerResponse);

    const response = await wllama.createChatCompletion({
        messages: [
            {
                role: "user",
                content: [{ type: "text", text }],
            },
        ],
        max_tokens: MAX_NEW_TOKENS,
        // The custom chat template reads the language codes from here.
        chat_template_kwargs: { source_lang_code: sourceLang, target_lang_code: targetLang },
    });
    const content = response.choices[0]?.message?.content;
    if (typeof content !== "string" || content.length === 0) {
        throw new Error("Translator returned an empty response.");
    }
    return content;
}

self.addEventListener("message", (event: MessageEvent<TranslateWorkerRequest>) => {
    const data = event.data;

    if (data.type === "init") {
        loadModel(data.modelSpec).catch((error: unknown) => {
            postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) } satisfies TranslateWorkerResponse);
        });
    }
    else if (data.type === "translate") {
        runTranslation(data.modelSpec, data.text, data.sourceLang, data.targetLang)
            .then((result) => {
                postMessage({ type: "result", text: result } satisfies TranslateWorkerResponse);
            })
            .catch((error: unknown) => {
                postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) } satisfies TranslateWorkerResponse);
            });
    }
});

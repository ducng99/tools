import { Wllama } from "@wllama/wllama";
import wllamaWasmUrl from "@wllama/wllama/esm/wasm/wllama.wasm?url";

const MODEL_REPO = "mradermacher/translategemma-4b-it-GGUF";
const MODEL_FILE = "translategemma-4b-it.Q4_K_M.gguf";
const MAX_NEW_TOKENS = 1024;

export interface TranslateWorkerInitRequest {
    type: "init";
}

export interface TranslateWorkerRunRequest {
    type: "translate";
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

let wllamaPromise: Promise<Wllama> | null = null;

function loadModel() {
    if (!wllamaPromise) {
        wllamaPromise = (async () => {
            postMessage({ type: "status", message: "Loading the on-device model…" } satisfies TranslateWorkerResponse);

            const wllama = new Wllama({ default: wllamaWasmUrl });
            await wllama.loadModelFromHF(
                { repo: MODEL_REPO, file: MODEL_FILE },
                {
                    progressCallback: ({ loaded, total }) => {
                        postMessage({ type: "progress", progress: { loaded, total } } satisfies TranslateWorkerResponse);
                    },
                },
            );

            postMessage({ type: "ready" } satisfies TranslateWorkerResponse);
            return wllama;
        })();
    }

    return wllamaPromise;
}

async function runTranslation(text: string, sourceLang: string, targetLang: string) {
    const wllama = await loadModel();

    postMessage({ type: "status", message: "Translating on-device…" } satisfies TranslateWorkerResponse);

    // The TranslateGemma chat template expects the language codes alongside
    // the text; wllama forwards the message fields to llama.cpp as-is.
    const messages = [
        {
            role: "user",
            content: [
                {
                    type: "text",
                    source_lang_code: sourceLang,
                    target_lang_code: targetLang,
                    text,
                },
            ],
        },
    ];

    const response = await wllama.createChatCompletion({
        messages: messages as unknown as Parameters<Wllama["createChatCompletion"]>[0]["messages"],
        max_tokens: MAX_NEW_TOKENS,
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
        loadModel().catch((error: unknown) => {
            postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) } satisfies TranslateWorkerResponse);
        });
    }
    else if (data.type === "translate") {
        runTranslation(data.text, data.sourceLang, data.targetLang)
            .then((result) => {
                postMessage({ type: "result", text: result } satisfies TranslateWorkerResponse);
            })
            .catch((error: unknown) => {
                postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) } satisfies TranslateWorkerResponse);
            });
    }
});

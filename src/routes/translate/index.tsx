import { For, Show, createEffect, createSignal, onCleanup } from "solid-js";
import type { ChangeEvent } from "../../utils";
import {
    DEFAULT_SOURCE_LANG,
    DEFAULT_TARGET_LANG,
    LANGUAGE_CODES,
    LANGUAGES,
} from "./extension";
import InputText from "./input_types/InputText";
import Translator from "./webgpu/Translator";
import { DEFAULT_MODEL_SPEC, parseModelSpec } from "../../workers/model-spec";
import { Tooltip } from "bootstrap";

const STORED_CONFIG_KEY = "translate-webapp-config";

function modelSpecError(spec: string): string | null {
    try {
        parseModelSpec(spec);
        return null;
    }
    catch (error: unknown) {
        return error instanceof Error ? error.message : String(error);
    }
}

export interface TranslateInputProps {
    sourceText: () => string;
    setSourceText: (value: string) => void;
}

type TranslationStatus =
    | { kind: "idle"; message: string }
    | { kind: "info"; message: string }
    | { kind: "error"; message: string };

const PLACEHOLDER_OUTPUT = "The translation will appear here.";

export default function ToolComponent() {
    document.title = "Translate";

    // eslint-disable-next-line no-unassigned-vars
    let copyButtonRef: HTMLButtonElement | undefined;
    let copyTooltip: Tooltip | undefined;
    let copyTooltipTimeout = 0;

    const [sourceLang, setSourceLang] = createSignal(DEFAULT_SOURCE_LANG);
    const [targetLang, setTargetLang] = createSignal(DEFAULT_TARGET_LANG);
    const [modelSpec, setModelSpec] = createSignal(DEFAULT_MODEL_SPEC);
    const [sourceText, setSourceText] = createSignal("");
    const [output, setOutput] = createSignal("");
    const [isTranslating, setIsTranslating] = createSignal(false);
    const [downloadProgress, setDownloadProgress] = createSignal<{ loaded: number; total: number } | null>(null);
    const [webgpuLoading, setWebgpuLoading] = createSignal(false);
    const [status, setStatus] = createSignal<TranslationStatus>({ kind: "idle", message: "Ready." });

    const isWebGpuReady = () => Translator.getInstance().isReady(modelSpec().trim());

    createEffect(() => {
        if (copyButtonRef) {
            copyTooltip = new Tooltip(copyButtonRef, {
                title: "Copied!",
                trigger: "manual",
            });
        }
    });

    onCleanup(() => {
        clearTimeout(copyTooltipTimeout);
        copyTooltip?.dispose();
    });

    // Restore persisted language preferences once on mount. Older stored
    // configs (remote-API era) may carry extra keys; they are ignored.
    let didRestore = false;
    createEffect(() => {
        if (didRestore) {
            return;
        }
        didRestore = true;
        const raw = typeof localStorage !== "undefined" ? localStorage.getItem(STORED_CONFIG_KEY) : null;
        if (!raw) {
            return;
        }
        try {
            const parsed = JSON.parse(raw) as { sourceLang?: unknown; targetLang?: unknown; modelSpec?: unknown };
            if (typeof parsed.sourceLang === "string" && LANGUAGE_CODES.has(parsed.sourceLang)) {
                setSourceLang(parsed.sourceLang);
            }
            if (typeof parsed.targetLang === "string" && LANGUAGE_CODES.has(parsed.targetLang)) {
                setTargetLang(parsed.targetLang);
            }
            if (typeof parsed.modelSpec === "string" && modelSpecError(parsed.modelSpec) === null) {
                setModelSpec(parsed.modelSpec);
            }
        }
        catch {
            localStorage.removeItem(STORED_CONFIG_KEY);
        }
    });

    const persistConfig = () => {
        try {
            localStorage.setItem(STORED_CONFIG_KEY, JSON.stringify({
                sourceLang: sourceLang(),
                targetLang: targetLang(),
                modelSpec: modelSpec(),
            }));
        }
        catch {
            // Ignore quota errors; the form still works without persistence.
        }
    };

    const handleModelSpecChange = (event: ChangeEvent<HTMLInputElement>) => {
        setModelSpec(event.currentTarget.value);
        persistConfig();
    };

    const handleSourceLangChange = (event: ChangeEvent<HTMLSelectElement>) => {
        setSourceLang(event.currentTarget.value);
        persistConfig();
    };

    const handleTargetLangChange = (event: ChangeEvent<HTMLSelectElement>) => {
        setTargetLang(event.currentTarget.value);
        persistConfig();
    };

    const handleSwapClick = () => {
        const previousSource = sourceLang();
        setSourceLang(targetLang());
        setTargetLang(previousSource);
        persistConfig();
    };

    const ensureWebGpuPipeline = async (spec: string) => {
        if (Translator.getInstance().isReady(spec)) {
            return;
        }
        setWebgpuLoading(true);
        setDownloadProgress(null);
        setStatus({ kind: "info", message: "Loading the on-device model (first run downloads the model)..." });
        try {
            await Translator.getInstance().init(spec, (progress: { loaded: number; total: number }) => {
                setDownloadProgress(progress);
            });
            setDownloadProgress(null);
            setStatus({ kind: "info", message: "On-device model is ready." });
        }
        catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            setStatus({ kind: "error", message: `Failed to load on-device model: ${message}` });
            throw error;
        }
        finally {
            setWebgpuLoading(false);
        }
    };

    const handleCopyClick = async () => {
        const text = output().trim();
        if (!text || text === PLACEHOLDER_OUTPUT) {
            setStatus({ kind: "error", message: "There is no translation to copy yet." });
            return;
        }
        try {
            await navigator.clipboard.writeText(text);
            clearTimeout(copyTooltipTimeout);
            copyTooltip?.show();
            copyTooltipTimeout = window.setTimeout(() => {
                copyTooltip?.hide();
            }, 1000);
            setStatus({ kind: "info", message: "Translation copied." });
        }
        catch {
            setStatus({ kind: "error", message: "Could not copy from this browser context." });
        }
    };

    const handleSubmit = (event: Event & { preventDefault: () => void }) => {
        event.preventDefault();

        const source = sourceLang();
        const target = targetLang();
        if (!LANGUAGE_CODES.has(source) || !LANGUAGE_CODES.has(target)) {
            setStatus({ kind: "error", message: "Choose supported source and target language codes." });
            return;
        }
        if (source === target) {
            setStatus({ kind: "error", message: "Choose different source and target languages." });
            return;
        }

        const text = sourceText().trim();
        if (!text) {
            setStatus({ kind: "error", message: "Enter text to translate." });
            return;
        }

        const spec = modelSpec().trim();
        const specError = modelSpecError(spec);
        if (specError) {
            setStatus({ kind: "error", message: specError });
            return;
        }

        persistConfig();
        void runWebGpuTranslation(spec, text, source, target);
    };

    const runWebGpuTranslation = async (spec: string, text: string, source: string, target: string) => {
        setOutput("");
        setIsTranslating(true);
        try {
            await ensureWebGpuPipeline(spec);
            setStatus({ kind: "info", message: "Translating on-device..." });
            const result = await Translator.getInstance().translate(spec, text, source, target);
            setOutput(result);
            setStatus({
                kind: "info",
                message: result.trim()
                    ? "Translation complete (on-device)."
                    : "The model returned an empty translation.",
            });
        }
        catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            setStatus({ kind: "error", message: `On-device translation failed: ${message}` });
        }
        finally {
            setIsTranslating(false);
        }
    };

    return (
        <div class="container mt-5">
            <h1>Translate</h1>
            <p class="text-muted">
                Translate text on-device in your browser with TranslateGemma. Nothing you enter is sent to a server. The first run downloads the model and is cached afterwards.
            </p>

            <form onSubmit={handleSubmit}>
                <div class="mb-3 p-3 border rounded">
                    <label class="form-label" for="translate-webgpu-model">Model</label>
                    <input
                        class="form-control"
                        classList={{ "is-invalid": modelSpecError(modelSpec()) !== null }}
                        id="translate-webgpu-model"
                        type="text"
                        value={modelSpec()}
                        placeholder={DEFAULT_MODEL_SPEC}
                        spellcheck={false}
                        autocomplete="off"
                        onInput={handleModelSpecChange}
                    />
                    <Show when={modelSpecError(modelSpec())}>
                        {error => <div class="invalid-feedback">{error()}</div>}
                    </Show>
                    <small class="text-muted d-block mt-1">
                        Any Hugging Face GGUF repo + quant, written as
                        {" "}
                        <code>org/repo:QUANT</code>
                        {" "}
                        — the quant is matched against the repo's GGUF files (e.g.
                        {" "}
                        <code>{DEFAULT_MODEL_SPEC}</code>
                        ). Intended for TranslateGemma GGUFs.
                    </small>
                    <small class="text-muted d-block mt-1">
                        Runs entirely in your browser via
                        {" "}
                        <a href="https://github.com/ngxson/wllama" target="_blank" rel="noopener noreferrer">wllama</a>
                        {" "}
                        (llama.cpp WebAssembly) with the WebGPU device. A WebGPU-capable browser is required.
                    </small>
                    <Show when={downloadProgress()}>
                        {(progress) => {
                            const percent = progress().total > 0
                                ? Math.min(100, Math.round((progress().loaded / progress().total) * 100))
                                : 0;
                            return (
                                <div class="mt-3" aria-live="polite">
                                    <div class="small mb-1">
                                        Downloading model…
                                        {" "}
                                        {percent}
                                        %
                                    </div>
                                    <div class="progress" style={{ height: "4px" }}>
                                        <div
                                            class="progress-bar"
                                            role="progressbar"
                                            style={{ width: `${percent}%` }}
                                            aria-valuenow={percent}
                                            aria-valuemin={0}
                                            aria-valuemax={100}
                                        >
                                        </div>
                                    </div>
                                </div>
                            );
                        }}
                    </Show>
                </div>

                <div class="row g-3 align-items-end mb-3">
                    <div class="col-12 col-md-5">
                        <label class="form-label" for="translate-source-lang">From</label>
                        <select
                            class="form-select"
                            id="translate-source-lang"
                            value={sourceLang()}
                            onChange={handleSourceLangChange}
                        >
                            <For each={LANGUAGES}>
                                {language => (
                                    <option value={language.code}>{`${language.name} (${language.code})`}</option>
                                )}
                            </For>
                        </select>
                    </div>
                    <div class="col-12 col-md-2 d-grid">
                        <button
                            type="button"
                            class="btn btn-outline-secondary"
                            id="translate-swap-languages"
                            aria-label="Swap source and target languages"
                            onClick={handleSwapClick}
                        >
                            <i class="bi bi-arrow-left-right" />
                            <span class="d-none d-md-inline">&nbsp;Swap</span>
                        </button>
                    </div>
                    <div class="col-12 col-md-5">
                        <label class="form-label" for="translate-target-lang">To</label>
                        <select
                            class="form-select"
                            id="translate-target-lang"
                            value={targetLang()}
                            onChange={handleTargetLangChange}
                        >
                            <For each={LANGUAGES}>
                                {language => (
                                    <option value={language.code}>{`${language.name} (${language.code})`}</option>
                                )}
                            </For>
                        </select>
                    </div>
                </div>

                <div class="mb-3">
                    <InputText sourceText={sourceText} setSourceText={setSourceText} />
                </div>

                <div class="mb-3 d-flex flex-wrap gap-2">
                    <button
                        type="submit"
                        class="btn btn-primary"
                        id="translate-submit"
                        disabled={isTranslating() || webgpuLoading()}
                    >
                        <Show
                            when={isTranslating() || webgpuLoading()}
                            fallback={isWebGpuReady() ? "Translate" : "Load model & translate"}
                        >
                            <span class="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true"></span>
                            {webgpuLoading() ? "Loading model..." : "Translating..."}
                        </Show>
                    </button>
                </div>
            </form>

            <Show when={status().kind === "error"}>
                <div class="alert alert-danger" role="alert">{status().message}</div>
            </Show>
            <Show when={status().kind !== "error" && status().message !== "Ready."}>
                <div class="text-muted small mb-3">{status().message}</div>
            </Show>

            <div class="mb-2 d-flex justify-content-between align-items-center">
                <label class="form-label mb-0" for="translate-output">Translation</label>
                <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    id="translate-copy-output"
                    onClick={handleCopyClick}
                    ref={copyButtonRef}
                >
                    <i class="bi bi-clipboard-fill" />
                    <span class="d-none d-md-inline">&nbsp;Copy</span>
                </button>
            </div>
            <textarea
                class="form-control"
                id="translate-output"
                rows={10}
                readOnly
                value={output() || PLACEHOLDER_OUTPUT}
            />

        </div>
    );
}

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
import type { ProgressInfo } from "@huggingface/transformers";
import { Tooltip } from "bootstrap";

interface FileProgress {
    file: string;
    progress: number;
}

const STORED_CONFIG_KEY = "translate-webapp-config";
const WEBGPU_MODEL_ID = "onnx-community/translategemma-text-4b-it-ONNX";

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
    const [sourceText, setSourceText] = createSignal("");
    const [output, setOutput] = createSignal("");
    const [isTranslating, setIsTranslating] = createSignal(false);
    const [webgpuProgressItems, setWebgpuProgressItems] = createSignal<Array<FileProgress>>([]);
    const [webgpuLoading, setWebgpuLoading] = createSignal(false);
    const [status, setStatus] = createSignal<TranslationStatus>({ kind: "idle", message: "Ready." });

    const isWebGpuReady = () => Translator.getInstance().isReady();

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
            const parsed = JSON.parse(raw) as { sourceLang?: unknown; targetLang?: unknown };
            if (typeof parsed.sourceLang === "string" && LANGUAGE_CODES.has(parsed.sourceLang)) {
                setSourceLang(parsed.sourceLang);
            }
            if (typeof parsed.targetLang === "string" && LANGUAGE_CODES.has(parsed.targetLang)) {
                setTargetLang(parsed.targetLang);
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
            }));
        }
        catch {
            // Ignore quota errors; the form still works without persistence.
        }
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

    const ensureWebGpuPipeline = async () => {
        if (isWebGpuReady()) {
            return;
        }
        setWebgpuLoading(true);
        setWebgpuProgressItems([]);
        setStatus({ kind: "info", message: "Loading the on-device model (first run downloads ~3.1 GB)..." });
        try {
            await Translator.getInstance().init((info: ProgressInfo) => {
                if (!("file" in info) || !info.file) {
                    return;
                }
                setWebgpuProgressItems((items) => {
                    if (info.status === "done") {
                        return items.filter(item => item.file !== info.file);
                    }
                    if (info.status !== "progress") {
                        return items;
                    }
                    const file = info.file;
                    const progress = info.progress;
                    const index = items.findIndex(item => item.file === file);
                    if (index === -1) {
                        return [...items, { file, progress }];
                    }
                    const next = [...items];
                    next[index] = { file, progress };
                    return next;
                });
            });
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

        persistConfig();
        void runWebGpuTranslation(text, source, target);
    };

    const runWebGpuTranslation = async (text: string, source: string, target: string) => {
        setOutput("");
        setIsTranslating(true);
        try {
            await ensureWebGpuPipeline();
            setStatus({ kind: "info", message: "Translating on-device..." });
            const result = await Translator.getInstance().translate(text, source, target);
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
                Translate text on-device in your browser with TranslateGemma. Nothing you enter is sent to a server. The first run downloads ~3.1&nbsp;GB and is cached afterwards.
            </p>

            <form onSubmit={handleSubmit}>
                <div class="mb-3 p-3 border rounded">
                    <label class="form-label" for="translate-webgpu-model">Model</label>
                    <input
                        class="form-control"
                        id="translate-webgpu-model"
                        type="text"
                        value={WEBGPU_MODEL_ID}
                        readOnly
                    />
                    <small class="text-muted d-block mt-1">
                        Runs entirely in your browser via
                        {" "}
                        <a href="https://huggingface.co/docs/transformers.js" target="_blank" rel="noopener noreferrer">transformers.js</a>
                        {" "}
                        with the WebGPU device. A WebGPU-capable browser is required.
                    </small>
                    <Show when={webgpuProgressItems().length > 0}>
                        <div class="mt-3" aria-live="polite">
                            <ul class="list-unstyled mb-0">
                                <For each={webgpuProgressItems()}>
                                    {item => (
                                        <li class="small mb-1">
                                            {item.file}
                                            {" - "}
                                            {item.progress.toFixed(0)}
                                            %
                                            <div class="progress" style={{ height: "4px" }}>
                                                <div
                                                    class="progress-bar"
                                                    role="progressbar"
                                                    style={{ width: `${item.progress}%` }}
                                                    aria-valuenow={Math.round(item.progress)}
                                                    aria-valuemin={0}
                                                    aria-valuemax={100}
                                                >
                                                </div>
                                            </div>
                                        </li>
                                    )}
                                </For>
                            </ul>
                        </div>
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

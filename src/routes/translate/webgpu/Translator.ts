import TranslateWorker from "../../../workers/translate?worker";
import type { TranslateWorkerRequest, TranslateWorkerResponse } from "../../../workers/translate";

type ProgressFn = (progress: { loaded: number; total: number }) => void;

class Translator {
    private static instance: Translator | null = null;
    private worker: Worker | null = null;
    private readySpec: string | null = null;
    private loadingSpec: string | null = null;
    private readyPromise: Promise<void> | null = null;
    private onProgress: ProgressFn | undefined;
    private pendingTranslate: ((text: string) => void) | null = null;
    private pendingReject: ((error: Error) => void) | null = null;

    private constructor() {}

    public static getInstance(): Translator {
        if (!Translator.instance) {
            Translator.instance = new Translator();
        }
        return Translator.instance;
    }

    public isReady(modelSpec: string): boolean {
        return this.readySpec === modelSpec;
    }

    private getWorker(): Worker {
        if (!this.worker) {
            this.worker = new TranslateWorker();
            this.worker.addEventListener("message", (event: MessageEvent<TranslateWorkerResponse>) => {
                const data = event.data;

                if (data.type === "progress") {
                    this.onProgress?.(data.progress);
                }
                else if (data.type === "result") {
                    this.pendingTranslate?.(data.text);
                    this.clearPending();
                }
                else if (data.type === "error") {
                    this.pendingReject?.(new Error(data.message));
                    this.clearPending();
                }
            });
        }

        return this.worker;
    }

    private clearPending() {
        this.pendingTranslate = null;
        this.pendingReject = null;
    }

    private resetWorker() {
        this.worker?.terminate();
        this.worker = null;
        this.readySpec = null;
        this.loadingSpec = null;
        this.readyPromise = null;
        this.pendingReject?.(new Error("The on-device model was changed before the translation finished."));
        this.clearPending();
    }

    public init(modelSpec: string, onProgress?: ProgressFn): Promise<void> {
        if (this.readySpec === modelSpec) {
            return Promise.resolve();
        }
        this.onProgress = onProgress;

        if (this.loadingSpec !== modelSpec || !this.readyPromise) {
            this.resetWorker();
            this.loadingSpec = modelSpec;
            this.readyPromise = new Promise<void>((resolve, reject) => {
                const worker = this.getWorker();
                const onMessage = (event: MessageEvent<TranslateWorkerResponse>) => {
                    const data = event.data;
                    if (data.type === "ready") {
                        worker.removeEventListener("message", onMessage);
                        this.readySpec = modelSpec;
                        this.loadingSpec = null;
                        resolve();
                    }
                    else if (data.type === "error") {
                        worker.removeEventListener("message", onMessage);
                        // Allow a retry on the next init() call.
                        this.loadingSpec = null;
                        this.readyPromise = null;
                        reject(new Error(data.message));
                    }
                };
                worker.addEventListener("message", onMessage);
                worker.postMessage({ type: "init", modelSpec } satisfies TranslateWorkerRequest);
            });
        }

        return this.readyPromise;
    }

    public async translate(modelSpec: string, text: string, sourceLang: string, targetLang: string): Promise<string> {
        await this.init(modelSpec);

        return new Promise<string>((resolve, reject) => {
            this.pendingTranslate = resolve;
            this.pendingReject = reject;
            this.getWorker().postMessage({ type: "translate", modelSpec, text, sourceLang, targetLang } satisfies TranslateWorkerRequest);
        });
    }
}

export default Translator;

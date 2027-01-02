export const DEFAULT_MODEL_SPEC = "mradermacher/translategemma-4b-it-GGUF:Q4_K_M";

export interface ParsedModelSpec {
    repo: string;
    quant: string;
}

const MODEL_SPEC_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+):([A-Za-z0-9_.-]+)$/;

/**
 * Parse a `<org>/<repo>:<quant>` model spec, e.g.
 * `mradermacher/translategemma-4b-it-GGUF:Q4_K_M`.
 */
export function parseModelSpec(spec: string): ParsedModelSpec {
    const match = MODEL_SPEC_RE.exec(spec.trim());
    if (!match) {
        throw new Error("Model must be in `org/repo:quant` format, e.g. `mradermacher/translategemma-4b-it-GGUF:Q4_K_M`.");
    }
    return { repo: match[1], quant: match[2] };
}

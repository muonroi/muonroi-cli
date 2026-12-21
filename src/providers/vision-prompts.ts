/** Construct vision instructions for the detected image context. */

/**
 * Structured layout schema returned for `design` context.
 * Downstream agents consume this JSON directly instead of re-parsing markdown.
 * Kept embedded in the prompt (not strict JSON-schema mode) for cross-provider portability.
 */
export const UI_LAYOUT_SCHEMA_HINT = `{
  "viewport": { "width": number, "height": number, "deviceClass": "mobile" | "tablet" | "desktop" },
  "tokens": {
    "colors": [{ "name": string, "hex": string, "role": "primary" | "secondary" | "accent" | "bg" | "fg" | "border" | "muted" }],
    "typography": [{ "role": "heading" | "body" | "caption" | "label", "fontFamily": string, "sizePx": number, "weight": number }],
    "spacingScalePx": number[],
    "radiusScalePx": number[]
  },
  "layout": { "type": "stack" | "grid" | "flex" | "absolute", "direction": "row" | "column", "gapPx": number, "columns": number | null },
  "components": [{
    "id": string,
    "role": "button" | "input" | "card" | "nav" | "header" | "footer" | "image" | "icon" | "text" | "list" | "modal" | "tabs" | "table" | "chart" | "container" | "other",
    "label": string,
    "text": string | null,
    "bbox": { "x": number, "y": number, "w": number, "h": number },
    "style": { "bgHex": string | null, "fgHex": string | null, "borderHex": string | null, "radiusPx": number | null, "shadow": string | null },
    "state": "default" | "hover" | "active" | "disabled" | "focus" | "error",
    "children": string[]
  }],
  "hierarchy": [{ "level": 1 | 2 | 3, "text": string, "componentId": string }],
  "notes": string[]
}`;

// ---------------------------------------------------------------------------
// Image context detection — tailors analysis prompts to the image type
// ---------------------------------------------------------------------------

export interface ImageContext {
  type: "web-screenshot" | "code" | "diagram" | "design" | "terminal" | "generic" | "user-query";
  hint?: string;
}

export function buildContextualPrompt(imageCount: number, context: ImageContext): string {
  const plural = imageCount > 1 ? `${imageCount} images` : "the image";

  const base = `Analyze ${plural} for a software developer using a CLI tool. `;

  switch (context.type) {
    case "web-screenshot":
      return (
        base +
        [
          "This is a web browser screenshot. Focus on:",
          "",
          "## Page Structure",
          "- Page title, URL if visible",
          "- Main layout sections (header, nav, sidebar, content, footer)",
          "- Current page state (loading, loaded, error, modal open)",
          "",
          "## Interactive Elements (CRITICAL for automation)",
          "- All buttons: label, state (enabled/disabled), approximate position",
          "- All form inputs: label, type, current value, placeholder",
          "- All links: text, destination if visible",
          "- Dropdowns, checkboxes, radio buttons, toggles",
          "- Any clickable or interactive element",
          "",
          "## Text Content",
          "- All visible text, organized by section",
          "- Error messages or alerts (HIGHLIGHT prominently)",
          "- Form validation messages, toast notifications",
          "",
          "## Visual State",
          "- Active/focused element, disabled elements",
          "- Loading indicators, progress bars",
          "- Scroll position (more content below/right?)",
          "- Overlays, modals, popups blocking interaction",
          "",
          "## Targeting Hints",
          "- Suggest text patterns or roles for key elements",
          "- Note elements that need scrolling to reach",
          "",
          "Be precise. Use markdown. For each interactive element, describe how to target it.",
        ].join("\n")
      );

    case "design":
      return [
        `Analyze ${plural} as a UI/UX design contract for a software developer who CANNOT see the image.`,
        "The output will be consumed by another AI agent to recreate or redesign this UI, so precision matters more than prose.",
        "",
        "Return ONLY a single JSON object matching this exact shape (no markdown, no commentary, no code fences):",
        UI_LAYOUT_SCHEMA_HINT,
        "",
        "Extraction rules:",
        "- bbox: pixel coordinates relative to the visible image (origin top-left). Estimate when unsure but never omit.",
        "- Colors: use 6-digit lowercase hex (#rrggbb). Sample dominant pixel, do not guess by name.",
        "- Typography sizePx: estimate from cap-height in pixels. Round to nearest 2.",
        "- spacingScalePx / radiusScalePx: list the DISTINCT values you observed, sorted ascending.",
        "- components[]: every visible interactive or content element. Use stable IDs like 'btn_signup', 'input_email'.",
        "- children[]: array of component IDs nested inside this component (containers/cards/nav).",
        "- hierarchy[]: visual reading order of headings — level=1 for hero/page title, 2 for section, 3 for sub.",
        "- text: the EXACT visible string. null only when the component has no text (icon-only).",
        "- notes[]: short strings for things the schema cannot capture — gradients, illustrations, motion cues, brand mood.",
        "",
        "If a field is genuinely not determinable, use null. Never invent values to fill the schema.",
      ].join("\n");

    case "code":
      return (
        base +
        [
          "This image contains code or a code editor. Focus on:",
          "- Transcribe ALL visible code EXACTLY as shown",
          "- Note the programming language",
          "- Highlight any syntax errors, warnings, or linting markers",
          "- Describe any error indicators (red underlines, gutter icons)",
          "- Note file name/path if visible",
          "- Note line numbers if visible",
        ].join("\n")
      );

    case "terminal":
      return (
        base +
        [
          "This is a terminal or console output. Focus on:",
          "- Transcribe ALL visible text EXACTLY",
          "- Highlight error messages, warnings, stack traces",
          "- Note the command that was run if visible",
          "- Note exit codes, status indicators",
          "- Describe the overall state (success, failure, in-progress)",
        ].join("\n")
      );

    case "diagram":
      return (
        base +
        [
          "This is a technical diagram. Focus on:",
          "- Diagram type (flowchart, sequence, architecture, ER, etc.)",
          "- All nodes/boxes and their labels",
          "- All connections/arrows and their labels/directions",
          "- The flow of data or control",
          "- Any groupings or boundaries",
          "- Legend or annotations if present",
          "Describe the diagram as structured text that can be recreated.",
        ].join("\n")
      );

    default: {
      const hint = context.hint ? `\nContext: ${context.hint}` : "";
      return (
        base +
        [
          `Provide a comprehensive analysis:${hint}`,
          "- Describe what the image shows overall",
          "- Transcribe any visible text exactly",
          "- Note colors, layout, and important visual details",
          "- If it's a UI: list interactive elements and how to target them",
          "- If it contains code: transcribe it exactly",
          "- If it's a diagram: describe the structure and connections",
          "- If it's a photo/graphic: describe relevant details for the developer's context",
          "Be precise — the developer cannot see this image and relies entirely on your description.",
        ].join("\n")
      );
    }
  }
}

export function buildFollowUpPrompt(question: string, imageCount: number): string {
  const plural = imageCount > 1 ? `${imageCount} images` : "the image";
  return [
    `You are a vision model. Look at ${plural} provided below and answer the developer's question based on what you actually see.`,
    "",
    `Question: ${question}`,
    "",
    "Answer the specific question directly. Be precise about visual details.",
    "If the question is about a UI element, describe how to target it (text, role, selector).",
    "For text in the image, transcribe exactly.",
    "Do NOT refuse on the basis of being text-only — you have full vision capability for this request.",
  ].join("\n");
}

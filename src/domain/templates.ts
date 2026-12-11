/** Fills "{name}" slots. Unknown slots throw, so a template can never send a raw placeholder. */
export function render(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, k: string) => {
    const v = values[k];
    if (v === undefined) throw new Error(`template slot not provided: ${k}`);
    return v;
  });
}

export const slotsOf = (template: string): string[] => [...template.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);

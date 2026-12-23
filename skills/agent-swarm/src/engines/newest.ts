// astra -> gpt-6.3-astra: the newest LAB-VERSION-FAMILY among the ids a CLI offers, so a preview or a sibling
// family never wins. Only a bare word is a family. Anything else (gpt-6.2-astra, o3) is a pin, used as it is
// without asking the CLI. tail = what the lab puts after the family, agy puts the effort there
export async function newest(model: string, lab: string, offered: () => Promise<string[]>, tail = ''): Promise<string> {
  if (!/^[a-z]+$/.test(model)) return model;
  const ids = await offered();
  const versions = ids.filter((id) => id.startsWith(`${lab}-`) && id.endsWith(`-${model}${tail}`))
    .map((id) => id.slice(lab.length + 1, -`-${model}${tail}`.length))
    .filter((version) => /^\d+([.-]\d+)*$/.test(version))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));  // numeric: 6.10 is after 6.9
  if (!versions.length) throw new Error(`no "${model}" model on offer. There is: ${ids.join(', ') || 'nothing'}`);
  return `${lab}-${versions.at(-1)}-${model}${tail}`;
}

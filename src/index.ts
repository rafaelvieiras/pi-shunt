import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerShunt } from "./extension.ts";

export default function (pi: ExtensionAPI): void {
	registerShunt(pi);
}

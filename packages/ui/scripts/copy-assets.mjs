import { cp, mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../src/styles/app.css", import.meta.url));
const destinationDirectory = fileURLToPath(new URL("../dist/styles", import.meta.url));
const destination = fileURLToPath(new URL("../dist/styles/app.css", import.meta.url));
const fontSource = fileURLToPath(new URL("../src/styles/fonts", import.meta.url));
const fontDestination = fileURLToPath(new URL("../dist/styles/fonts", import.meta.url));

await mkdir(destinationDirectory, { recursive: true });
await cp(source, destination);
await rm(fontDestination, { recursive: true, force: true });
await cp(fontSource, fontDestination, { recursive: true });

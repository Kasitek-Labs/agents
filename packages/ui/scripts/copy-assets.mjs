import { cp, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../src/styles/app.css", import.meta.url));
const destinationDirectory = fileURLToPath(new URL("../dist/styles", import.meta.url));
const destination = fileURLToPath(new URL("../dist/styles/app.css", import.meta.url));

await mkdir(destinationDirectory, { recursive: true });
await cp(source, destination);

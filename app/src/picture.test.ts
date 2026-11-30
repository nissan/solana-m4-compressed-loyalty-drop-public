import { readFileSync } from "node:fs";

import { describe, expect, test } from "vitest";

import { pictureAt } from "./picture.js";

const FOLDER = "https://raw.githubusercontent.com/nissan/solana-m4-compressed-loyalty-drop-public/main/metadata/";
const URI = `${FOLDER}loyalty-drop.json`;
const IMAGE = `${FOLDER}loyalty-drop.png`;
const published = readFileSync(new URL("../../metadata/loyalty-drop.json", import.meta.url), "utf8");

const serving = (body: string) => async () => body;
const naming = (image: unknown) => serving(JSON.stringify({ name: "Loyalty Drop", image }));

describe("M4-008-S1: the metadata file this repository publishes", () => {
  test("names the collectible, describes it, and points at the picture beside it", async () => {
    const metadata = JSON.parse(published) as { name: string; description: string; image: string };
    expect(metadata.name).toBe("Loyalty Drop");
    expect(metadata.description).toContain("AI-generated");
    expect(metadata.image).toBe(IMAGE);
    expect(readFileSync(new URL("../../metadata/loyalty-drop.png", import.meta.url)).subarray(1, 4).toString()).toBe("PNG");
  });

  test("is read from the address the drop was made with, and gives the picture's address", async () => {
    const asked: string[] = [];
    const picture = await pictureAt(URI, async (url) => {
      asked.push(url);
      return published;
    });
    expect(picture).toEqual({ uri: URI, image: IMAGE });
    expect(asked).toEqual([URI]);
  });
});

describe("M4-008-S3: no picture is shown unless it sits beside the drop's own metadata file", () => {
  test("a picture on another host, in another folder, or in another repository on the same host", async () => {
    for (const elsewhere of [
      "https://example.com/loyalty-drop.png",
      "https://raw.githubusercontent.com/nissan/solana-m4-compressed-loyalty-drop-public/main/other/loyalty-drop.png",
      "https://raw.githubusercontent.com/someone/else/main/metadata/loyalty-drop.png",
      `${FOLDER.slice(0, -1)}-copy/loyalty-drop.png`,
    ]) {
      expect(await pictureAt(URI, naming(elsewhere)), elsewhere).toBeNull();
    }
  });

  test("a picture address that is not plain https, or would not fit in a security header", async () => {
    for (const odd of [
      IMAGE.replace("https:", "http:"),
      `data:image/png;base64,AAAA`,
      `${IMAGE}; script-src *`,
      `${IMAGE} https://example.com`,
      `${IMAGE}?size=1`,
      FOLDER,
    ]) {
      expect(await pictureAt(URI, naming(odd)), odd).toBeNull();
    }
  });

  test("a metadata file with no picture, a picture that is not text, or that is not JSON", async () => {
    expect(await pictureAt(URI, serving(JSON.stringify({ name: "Loyalty Drop" })))).toBeNull();
    expect(await pictureAt(URI, naming(42))).toBeNull();
    expect(await pictureAt(URI, serving("null"))).toBeNull();
    expect(await pictureAt(URI, serving("<html>Not found</html>"))).toBeNull();
  });

  test("a metadata file that cannot be read", async () => {
    const failing = async () => {
      throw new Error("status 404");
    };
    expect(await pictureAt(URI, failing)).toBeNull();
  });

  test("a metadata address that is not plain https is not read at all", async () => {
    const asked: string[] = [];
    const read = async (url: string) => {
      asked.push(url);
      return published;
    };
    for (const uri of [URI.replace("https:", "http:"), `${URI}?x=1`, "file:///etc/passwd", "https://example.com"]) {
      expect(await pictureAt(uri, read), uri).toBeNull();
    }
    expect(asked).toEqual([]);
  });
});

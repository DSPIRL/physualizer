import type { ArtworkFrame } from "../feed/protocol";

export type ArtworkDecoder = (data: Uint8Array, type: string) => Promise<ImageBitmap>;

const decodeImage: ArtworkDecoder = (data, type) => createImageBitmap(new Blob([data as BlobPart], { type }));

export class ArtworkLoader {
  private latest = 0;
  private shown: ImageBitmap | null = null;

  constructor(
    private readonly apply: (image: ImageBitmap | null) => void,
    private readonly decode: ArtworkDecoder = decodeImage,
  ) {}

  get ready(): boolean {
    return this.shown !== null;
  }

  async receive(frame: ArtworkFrame): Promise<void> {
    const ticket = ++this.latest;
    let image: ImageBitmap | null = null;
    if (frame.format) {
      try {
        image = await this.decode(frame.data, `image/${frame.format}`);
      } catch (error) {
        console.warn("Artwork could not be decoded", error);
      }
    }
    if (ticket !== this.latest) {
      image?.close();
      return;
    }
    this.show(image);
  }

  show(image: ImageBitmap | null): void {
    const previous = this.shown;
    this.shown = image;
    this.apply(image);
    if (previous && previous !== image) previous.close();
  }

  clear(): void {
    this.latest++;
    this.show(null);
  }
}

export async function testArtwork(title: string, size = 256): Promise<ImageBitmap> {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const g = canvas.getContext("2d");
  if (!g) throw new Error("no 2D canvas");
  const gradient = g.createLinearGradient(0, 0, size, size);
  gradient.addColorStop(0, "#ff3d7f");
  gradient.addColorStop(0.5, "#7b2ff7");
  gradient.addColorStop(1, "#00c2ff");
  g.fillStyle = gradient;
  g.fillRect(0, 0, size, size);
  g.strokeStyle = "rgb(255 255 255 / 0.35)";
  g.lineWidth = size / 64;
  for (let r = size * 0.12; r < size * 0.75; r += size * 0.09) {
    g.beginPath();
    g.arc(size * 0.5, size * 0.5, r, 0, Math.PI * 2);
    g.stroke();
  }
  g.fillStyle = "#fff";
  g.font = `bold ${Math.round(size / 9)}px sans-serif`;
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(title, size / 2, size / 2, size * 0.85);
  return createImageBitmap(canvas);
}

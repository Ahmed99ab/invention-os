// Registered real-data benchmarks for the compute lab. A benchmark fixes the data, the split, the metrics and the
// interface a method must implement; the trusted evaluator (lab/compute/evaluate.py) computes every number.
import type { Mission } from '../types.js';

export interface Benchmark {
  id: string;
  title: string;
  match: RegExp;                 // which missions it serves (title and problem text)
  task: string;
  data: string;
  metrics: { id: 'top1' | 'top5' | 'mrr'; meaning: string }[];
  primary: 'top1' | 'top5' | 'mrr';
  interface: string;
  baselines: string[];
  limitations: string[];
}

export const BENCHMARKS: Record<string, Benchmark> = {
  'cat-reid-v1': {
    id: 'cat-reid-v1',
    title: 'Lost-and-found cat photo matching (individual cats)',
    match: /cat|قط|re-?identif|photo match|مطابقة/i,
    task: 'For each cat, one photo is the "lost" report (gallery); every other photo of that cat is a "found" sighting (query). A method turns photos into vectors; each query is matched to the gallery by cosine similarity. Success is finding the right cat among all cats of the split.',
    data: 'Cat Individual Images (Kaggle timost1234/cat-individuals, CC BY 4.0, one folder per cat). Development split: 150 cats, up to 8 photos each, used while improving a method. Test split: a disjoint 150 cats, used once for the final measurement. Photos resized to at most 320 px.',
    metrics: [
      { id: 'top1', meaning: 'share of found photos whose best match is the right cat (chance is 1 in 150)' },
      { id: 'top5', meaning: 'share whose right cat is among the 5 best matches (what a person would review)' },
      { id: 'mrr', meaning: 'mean reciprocal rank of the right cat' },
    ],
    primary: 'top1',
    interface: `A Python 3.11 module that defines embed(images) -> numpy.ndarray of shape (len(images), d), where images is a list of PIL.Image in RGB. Optionally BATCH_SIZE = int (default 32).
It runs offline in a sandbox: no network, no environment variables, no labels, 4 CPU cores, about 14 GB RAM, 20 minutes for about 1,000 photos.
Installed packages: torch (CPU), torchvision, transformers, numpy, scipy, scikit-learn, pillow. Pretrained weights exist ONLY at these local folders (load with from_pretrained(folder)):
- /models/dinov2-small  (facebook/dinov2-small, AutoModel + AutoImageProcessor)
- /models/dinov2-base   (facebook/dinov2-base, AutoModel + AutoImageProcessor)
- /models/clip-vit-base-patch32 (openai/clip-vit-base-patch32, CLIPModel + CLIPProcessor; use get_image_features)
Load models once at module level, use torch.no_grad(), and return float32. Do not read or write other files.`,
    baselines: ['color_histogram'],
    limitations: [
      'Photos come from one public dataset; lost-and-found photos in real use differ (lighting, distance, phone cameras).',
      'One gallery photo per cat and 150 cats per split: a real service may compare against more cats, which lowers accuracy.',
      'Identities with fewer than 4 photos are excluded.',
    ],
  },
};

export function benchmarkFor(m: Pick<Mission, 'title' | 'problem'>): Benchmark | null {
  const text = `${m.title} ${m.problem}`;
  return Object.values(BENCHMARKS).find(b => b.match.test(text)) ?? null;
}

# Computational Biology Laboratory

A permanent part of the compute lab, not a separate application. It runs real scientific tools on real public data
in the same sandbox, with the same pre-registration, held-out tests, trusted evaluators and Capability Verification
Framework as every other compute experiment.

## First research programme

Mission file `missions/skin-regeneration.json` (project "Computational Biology Laboratory"): scarless skin healing,
adult scarring and fibrosis, dermal regeneration, graft alternatives, regenerative biomaterials, fibroblast
behaviour and gene regulatory networks (EN1, YAP/TAZ, TGF-beta). The engine proposes competing mechanistic
hypotheses; each one that can be tested becomes a compute experiment on a biology plug-in.

## Plug-in `skin-fibrosis-fib-v1`

| | Development | Held-out test (used once) |
|---|---|---|
| Cohort | GSE163973 (Deng et al. 2021, Nat Commun) | GSE299141 (independent group) |
| Contrast | 3 keloids vs 3 normal scars | 5 systemic sclerosis vs 4 healthy skin |
| Fibroblasts | 12,486 | 7,081 |

- Same processing for both: QC (300+ genes, under 20% mitochondrial), one fibroblast marker rule, normalisation,
  shared genes, at most 2,500 fibroblasts per sample.
- A method scores each fibroblast from expression only (no sample or label). The evaluator reports cell-level AUROC
  with a 95% interval from resampling whole samples, and the AUROC of per-sample means.
- Baselines: random (chance), COL1A1 alone, and total RNA counts as a technical negative control.
- Measured dry run of the baselines (branch run, no engine): COL1A1 AUROC 0.734 dev and 0.732 test; library size
  0.648 dev and 0.551 test; random 0.50.
- Instruments in the sandbox: Scanpy, anndata, decoupler, and the PROGENy, CollecTRI and MSigDB hallmark tables
  (offline copies under `/models/decoupler`).
- GSE282885 (keloid vs normal skin) was tried as the test cohort and dropped: mostly epidermis, one control sample
  yielded no fibroblasts.

## Evidence classes

Every output carries one of four classes (`src/compute/outputs.ts`): `published_evidence` (quoted from a source),
`computational_result` (measured by running code on real data: an association or prediction, never experimental
or clinical validation), `simulated_result` (from a simulation such as PhysiCell, never a measurement of tissue),
`unverified_hypothesis`.

## Scientific tool registry

`lab/tools/registry.json` lists each tool with its source, licence, hardware needs, measured feasibility on a free
runner and status: candidate, feasible, installed, measured. Every compute run checks which Python tools import in
the sandbox. Every measured held-out result records which registered tools its code imported, with the value and the
best baseline (`src/compute/tools.ts`, `GET /api/compute/tools`). Installing a new tool changes
`lab/compute/requirements.txt` and needs the owner's merge.

## Feasibility on a free runner (2 cores, 7 GB RAM)

| Tool | Result |
|---|---|
| Scanpy | installs in 38 s; standard pipeline on 2,700 cells in 51 s |
| scVI | installs in 80 s (1.8 GB); training not yet timed |
| decoupler | installs in 32 s |
| OpenMM | installs in 7 s; CPU self-test passes |
| PhysiCell | builds in 36 s; template simulation runs in 3 min 40 s |
| Tellurium | installs, import fails (missing `six`) |
| CellOracle | not yet confirmed |
| ESMFold | not feasible (needs about 15 GB RAM); use AlphaFold DB structures |
| BioModels API | refused the runner (403) |

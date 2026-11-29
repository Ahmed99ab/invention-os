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

## How the lab works on its own

Given a long-term mission, the engine runs this loop without instructions for each step:

1. **Hypotheses.** The research cycle proposes competing mechanisms, critiques and scores them (existing engine).
2. **Benchmark choice.** For each untested hypothesis the Experimenter picks a fixed plug-in (such as
   `skin-fibrosis-fib-v1`), one of the mission's own studies, or asks for a new study (`src/compute/compute.ts`).
3. **Data discovery.** For a new study the Experimenter writes GEO search terms. The engine searches NCBI GEO itself
   (E-utilities, public and free, GET only) and keeps a per-mission catalogue of human single-cell series
   (`src/compute/studies.ts`).
4. **Study design.** The Experimenter picks a development series and an independent test series and assigns each
   sample to case or control from its GEO description. The code checks the design, not a model:
   - both series were found by the engine's own search and describe single-cell data with per-sample files;
   - they are different series from different publications;
   - each group has 3 to 16 samples, every sample belongs to its series, and none is in both groups;
   - the cell type and area are from the template's fixed lists.
   The design and its assumptions are logged before any data is read.
5. **Building the data.** The runner downloads and builds the cohorts with the template plug-in
   (`lab/benchmarks/scrna-study-v1`, `lab/bio/scrna.py`). It uses the same QC and marker rule for both, at least 50
   cells per sample, archives up to 6 GB, and at least 5,000 shared genes. A study that cannot be built is marked
   unusable with the reason, and its hypothesis is free to get another study (at most 3 tries).
6. **Experiment.** Pre-registration, iterations on development, and one held-out test, judged in code. The rules
   are the same as for every compute experiment.
7. **Lab notebook.** Every new method sees the mission's earlier compute experiments (hypothesis, benchmark,
   verdict, numbers) and the code of the best held-out method on the same benchmark family. This is built from
   stored runs only, so each method starts from the lab's best rather than from nothing.
8. **Research map.** `GET /api/biolab/<mission>` shows each hypothesis with its status and evidence class, every
   study with its cohorts and assumptions, the public series found but not yet used (unexplored data), and the
   searches made so far.

The template knows no disease. Any case-vs-control question on public human single-cell data (another organ,
another cell type) runs through the same code: a new mission is enough. A new kind of data, such as spatial data,
protein structures or simulations, is a new template plug-in.

Checked on real data (branch run 46284697902, no engine involved):
- GEO search returns 20 human single-cell series for "keloid single cell" and for "systemic sclerosis skin
  single cell", with their samples and file types. "fetal skin wound scarless" returns none, so fetal data has to
  be found with other terms or does not exist on GEO in a usable form.
- A study written the way the engine writes one (GSM accessions only) was built by the template in 118 s:
  12,486 keloid and normal-scar fibroblasts for development, and 7,046 systemic sclerosis and healthy fibroblasts
  for the test. The 50-cell rule refused one patient sample with 35 fibroblasts, so the run used 4 vs 4.
- Technical baselines on the test cohort: detected genes AUROC 0.556, library size 0.543, random 0.508. Peak
  memory was 1.5 GB.

What it does not do: it does not read labels from anything but GEO's own sample descriptions, and those can be
wrong. That risk is listed in every study's limitations. It never treats a computational result as experimental
or clinical evidence.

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

## Capability gateway (every lab, not only biology)

When a method needs a capability the lab lacks, the lab acquires it itself (`src/compute/acquire.ts`):

1. **Need.** A method crashes with `ModuleNotFoundError`, or the Engineer asks in `needs` for a package, a model, a
   dataset or a piece of software.
2. **Discover.** Adapters search the public sources: PyPI (packages), Hugging Face (models and datasets) and
   GitHub (repositories). Every candidate is vetted and the best one that passes every rule is chosen.
3. **Vet, by rules in code (never a model):**
   - **PyPI:** an open licence (non-commercial terms are refused), a Linux CPU wheel so installing runs no package
     code, under 400 MB, at least 5 releases over a year (a guard against look-alike packages), not yanked.
   - **Hugging Face:** public and not gated, an open licence, no repository code needed to load it, weights only
     as safetensors or ONNX (pickle files are left out), pinned to a commit, a SHA-256 for every large file, and
     2 GB in total at most.
   - **GitHub:** an open licence, not archived, and a wheel of the same project on PyPI that links back to the
     repository. Without one, the request waits for the owner, because running repository code is a permission
     the lab does not have.
4. **Integrate.** The runner gets the exact version, with no secrets in its environment.
   - Packages are installed from wheels only, with constraints that keep every installed version unchanged.
   - Model and data files come from the pinned commit, each checked against its hash.
   - Each one is then imported or read inside the sandbox, which has no network.
5. **Register.** A working capability joins the tool registry as `acquired` and is offered to the Engineer. It
   counts as useful only when a method using it passes a held-out test above every baseline.
6. **Monitor.**
   - Three crashes inside an acquired package's own code disable it, and the previous working version is used
     again.
   - Newer versions are checked weekly and trialled before they replace the working one.
   - A reinstall that fails counts as a failure.

Refused, failed and waiting requests are kept with their reasons and every candidate's checks
(`GET /api/compute/acquisitions`). Moving a capability into `lab/compute/requirements.txt` permanently is still an
owner merge.

# Bitbucket Pipelines Pipe: Tribunl Verdict

Judge delivered work with Tribunl, an independent evaluator, and gate a later pipeline step on the verdict.

**Status: source published Dec 22, 2026, Docker image pending.** No marketplace listing or endorsement claimed. Pipe reference below is placeholder until image publishes.

Tribunl checks delivered work against a brief (the checklist the work is judged by) inside a trusted execution environment and returns a complete or reject verdict with a Merkle evidence bundle. Anyone can re-check the receipt later at [thetribunl.com/verdicts](https://thetribunl.com/verdicts). Tribunl is verification, not permission: it never holds job funds, it charges the same flat fee on complete or reject, and it does not decide whether you may deploy or release payment. Your pipeline does that, and this pipe feeds it by failing the gate step on anything that is not a final signed complete.

The logic is a port of the Tribunl GitHub Action v1.1.0 releasable signal via the GitLab component, adapted to Bitbucket: pipe variables instead of action inputs, a receipt JSON plus env file as step artifacts instead of step outputs, and the step exit code as the gate.

## YAML Definition

Add the following snippet to the script section of your `bitbucket-pipelines.yml` file:

```yaml
- pipe: docker://tribunl/tribunl-bitbucket-pipe:0.1.0
  variables:
    TRIBUNL_API_KEY: $TRIBUNL_API_KEY
    BRIEF: '<string>'
    DELIVERABLE_FILE: '<string>'
    # CHECKLIST_ID: '<string>' # Optional.
    # MODE: '<string>' # Optional. Default: fail-closed.
    # FINALITY: '<string>' # Optional. Default: appeal-window.
```

The image name above is a placeholder until the pipe is published. A full pipeline with a build step, this gate step, and a deploy step that only runs on a pass is in [examples/bitbucket-pipelines.yml](examples/bitbucket-pipelines.yml).

## Variables

| Variable | Usage |
| --- | --- |
| TRIBUNL_API_KEY (*) | Tribunl API key. Save it as a secured repository or workspace variable and pass it as `$TRIBUNL_API_KEY`. Never paste the literal key into `bitbucket-pipelines.yml`. |
| BRIEF | The checklist the work is judged by, as text. A clear brief makes a better checklist. |
| BRIEF_FILE | Path to a brief file in the clone directory, used when BRIEF is empty. |
| CHECKLIST_ID | House checklist name: `core-research`, `core-code`, `core-data`, `retail`, or `b2b`. A job type name (`research`, `code`, `data`, `retail`, `b2b`, `core`) also works. Unknown values fail validation instead of being guessed. There is no server rubric-id lookup in this pack. |
| JOB_TYPE | Job type when CHECKLIST_ID is not set. Default: `code`. |
| RUBRIC | Custom checklist as text or JSON, passed through to the judge. Use this instead of CHECKLIST_ID for a custom rubric. |
| DELIVERABLE | The delivered work to judge, as inline content. |
| DELIVERABLE_FILE | Path to the delivered work in the clone directory, usually a build artifact from an earlier step. Preferred over DELIVERABLE when both are set. One of the two is required. |
| MODE | `fail-closed` (default) or `advisory`. Fail-closed exits nonzero unless the verdict is a final signed complete. Advisory always exits 0 and never marks releasable, even on a final signed complete. |
| FINALITY | `appeal-window` (default) or `immediate`. Immediate releases on complete and a later appeal cannot pull money back, so it is explicit opt-in chosen before judging. |
| APPEAL_WAIVED | `true` only with a real recorded waiver from the party who could appeal. Default: `false`. |
| JOB_VALUE_USD | Value of the job in USD. Default: `100`. Minimum 25 for code jobs. |
| AGREEMENT_ID | Your agreement identifier, bound into the receipt and the derived idempotency key. |
| IDEMPOTENCY_KEY | Override for the derived idempotency key. Normally leave unset so the key stays stable across reruns. |
| PRIOR_RECEIPT_FILE | Receipt artifact from an earlier run of this pipe for the same agreement. When it binds, the pipe finalizes from the recorded receipt with no new submit and no new charge. |
| POLL_TIMEOUT_SECONDS | How long to wait for the verdict. Default: `600`. A task still pending at the deadline holds. |
| POLL_INTERVAL_SECONDS | Poll interval. Default: `5`. |
| RECEIPT_FILE | Where the receipt JSON is written, relative to the clone directory. Default: `tribunl-receipt.json`. |
| OUTPUT_FILE | Where the env file is written, relative to the clone directory. Default: `tribunl-output.env`. |
| BASE_URL | Tribunl bridge base URL. Default: `https://a2a.thetribunl.com`. |
| DEBUG | Extra log lines, never including the API key or the deliverable. Default: `false`. |

(*) = required variable.

## Details

### The gate

The pipe returns a verdict signal only. It takes no payment, release, merge, or deploy action. In `fail-closed` mode (the default) the pipe exits 0 only on a final signed complete verdict. Every other outcome exits nonzero, the step fails, and by default Bitbucket stops the pipeline, so a later deploy or release step does not run. In `advisory` mode the pipe always exits 0 and never marks releasable, even on a final signed complete. Advisory is for observing verdicts before gating on them. Nothing may release payment, merge, or deploy on an advisory result.

`TRIBUNL_RELEASABLE` in the env file, and `releasable` in the receipt JSON, are true only on a signed complete verdict that is final. Every other outcome holds:

| Outcome | `TRIBUNL_STATE` | `TRIBUNL_REASON` | Exit (fail-closed) |
| --- | --- | --- | --- |
| Complete, final | `released` | (empty) | 0 |
| Complete, inside appeal window | `pending-finality` | `appeal-window` | nonzero |
| Reject | `held` | `reject` | nonzero |
| Task still pending at poll timeout | `held` | `timeout` | nonzero |
| Payment required for the verdict fee | `held` | `payment-required` | nonzero |
| HTTP error | `held` | `http-error` | nonzero |
| Malformed or non-JSON response | `held` | `malformed` | nonzero |
| Unknown verdict value | `held` | `unknown-verdict` | nonzero |
| Complete but unsigned (no leaf or signer) | `held` | `unsigned-verdict` | nonzero |
| Judge error, validation failure | `held` | `error` or `validation` | nonzero |
| Advisory mode, would have released | `held` | `advisory-mode` | 0 |

Finality defaults to `appeal-window`: a complete verdict inside the 48 hour appeal window returns `pending-finality`, releasable stays false, and the gate step fails. That is deliberate. To release after the window without re-judging, restore the receipt artifact from the first run and rerun with `PRIOR_RECEIPT_FILE` set: the recorded receipt is verified against the current task state, finality stays pinned to the value chosen before judging, and no new verdict is submitted or charged. Choose `FINALITY: immediate` up front only when the parties have agreed that complete releases at once and a later appeal cannot pull money back.

### Pay on Complete

The deploy moment and the pay moment are the same shape: work is delivered, an independent judge checks it against a checklist locked before judging, complete releases, reject holds. This pipe emits that signal for CI. Spec: [Pay on Complete v0.1](https://thetribunl.com/standard/pay-on-complete-0.1/). Guide: [thetribunl.com/pay-on-complete](https://thetribunl.com/pay-on-complete/).

Tribunl never holds job funds and earns the same flat fee on complete or reject, so it has no stake in which way the verdict goes. Your later step is your own rail code. It must dedupe on `TRIBUNL_IDEMPOTENCY_KEY` so a pipeline rerun cannot pay or deploy twice.

### Idempotency, stated plainly

When `IDEMPOTENCY_KEY` is not supplied, the pipe derives one from the agreement id, checklist, brief hash, deliverable hash, and commit (`BITBUCKET_COMMIT`). The same inputs on a rerun derive the same key, so your release step can dedupe on it. Submit is not claimed to be server-idempotent: a plain rerun without `PRIOR_RECEIPT_FILE` could create, and charge for, a second verdict. The prior-receipt path above is the no-re-judge rerun.

### Outputs

The pipe writes two files into the clone directory on every path, including failures, so a later step never has to guess. Absence of the files also means held.

- `tribunl-receipt.json`: the Release Signal receipt. Verdict, state, reason, mode, releasable, checklist id and hash, brief and deliverable hashes, leaf, signer, receipt URL, appeal deadline, idempotency key, failed checks. Unknown upstream fields are null, never invented. The API key never appears here.
- `tribunl-output.env`: single-line `TRIBUNL_*` variables a later step can source, including `TRIBUNL_RELEASABLE`, `TRIBUNL_STATE`, `TRIBUNL_REASON`, `TRIBUNL_IDEMPOTENCY_KEY`, and `TRIBUNL_APPEAL_DEADLINE`.

Declare both as artifacts on the gate step, as the example does, if a later step or a finalization rerun needs them. The primary gate is the exit code, not the files.

### Limits

- Brief is capped at 8,000 characters and deliverable at 40,000, with a truncation note the judge can see. Brief plus deliverable is capped at 120,000.
- No diff mode in this pack. Pass the output to judge as `DELIVERABLE_FILE`, usually a build artifact, or as inline `DELIVERABLE` content.
- No server rubric-id lookup. `CHECKLIST_ID` names a house checklist, and a custom checklist travels as `RUBRIC` text or JSON.
- CI cannot pay interactively. If the key needs payment before judging, the pipe holds with `payment-required`. Set up a trial, prepaid balance, or card on file for the key first.
- An appeal verdict is a separate record. If an appeal was filed against a recorded complete, check the receipt URL before releasing on a prior receipt.
- The pipe container, artifact sharing between steps, and secured variable behavior have not been exercised on Bitbucket yet. That is the live smoke gate below, not a claim made here.

### Local tests

Mock tests only. No network, no account, no spend.

```sh
npm test
npm run check
```

`npm test` runs the Node test suite with a stubbed fetch: complete releasable with exit 0, reject, pending-finality, pending at timeout, unsigned, malformed, unknown verdict, HTTP error on submit and poll, advisory mode never releasable, idempotency derivation, prior-receipt finalization, and validation holds. To exercise the entrypoint the way the container will, run `sh pipe/pipe.sh` with pipe variables set. To build the image locally once Docker is available: `docker build -t tribunl-bitbucket-pipe:0.1.0 .` and run it with `-e` variables and the clone directory mounted. Building locally publishes nothing.

### Next gates, each its own founder yes

1. Live smoke in a Bitbucket test repository with a founder key: reject branch and complete branch both checked on screen, artifact files confirmed, secured variable masking confirmed in logs.
2. Docker Hub account and public image publish, with the placeholder image name in `pipe.yml` and the examples replaced by the real one.
3. Bitbucket pipe repository creation and first tagged release.
4. Marketplace submission, if pursued, after the live smoke passes.
5. Discovery sync after a listing is real: site, docs, llms.txt, agent card, registration, OpenAPI, GitHub. No copy may claim the listing before it exists.

## Prerequisites

- A Tribunl API key from [thetribunl.com](https://thetribunl.com), saved as a secured repository or workspace variable named `TRIBUNL_API_KEY`.
- A brief that states the checklist the work is judged by, and a deliverable file or content for the pipe to judge.
- A payment method, trial, or prepaid balance on the key, since CI cannot pay interactively.
- Once published, a public pipe image. Today the image reference is a placeholder and source is published, image pending.

## Examples

Basic example, gating on a build artifact. The full pipeline, including the build step before and the deploy step after, is in [examples/bitbucket-pipelines.yml](examples/bitbucket-pipelines.yml).

```yaml
script:
  - pipe: docker://tribunl/tribunl-bitbucket-pipe:0.1.0
    variables:
      TRIBUNL_API_KEY: $TRIBUNL_API_KEY
      BRIEF: 'The release notes must list every breaking change and the migration step for each one.'
      DELIVERABLE_FILE: 'dist/release-notes.md'
      FINALITY: 'immediate'
```

Advisory example, observing verdicts without gating. Advisory never marks releasable, so nothing may deploy or release on this result.

```yaml
script:
  - pipe: docker://tribunl/tribunl-bitbucket-pipe:0.1.0
    variables:
      TRIBUNL_API_KEY: $TRIBUNL_API_KEY
      BRIEF_FILE: 'docs/checklist.md'
      DELIVERABLE_FILE: 'dist/output.txt'
      MODE: 'advisory'
```

Finalization rerun after the appeal window, with the receipt artifact from the first run restored into the clone directory:

```yaml
script:
  - pipe: docker://tribunl/tribunl-bitbucket-pipe:0.1.0
    variables:
      TRIBUNL_API_KEY: $TRIBUNL_API_KEY
      BRIEF_FILE: 'docs/checklist.md'
      DELIVERABLE_FILE: 'dist/output.txt'
      PRIOR_RECEIPT_FILE: 'tribunl-receipt.json'
```

## Support

If you have an issue or feature request, start at [thetribunl.com](https://thetribunl.com). Include the pipe version, the relevant log lines with secrets removed, the receipt JSON if you have one, and steps to reproduce. Docker image pending, so live pipe support does not exist yet.

## License

Copyright (c) 2026 Tribunl. MIT licensed, see [LICENSE](LICENSE) file.

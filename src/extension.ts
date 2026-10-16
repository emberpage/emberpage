import { Effect, Exit, Predicate, Schema } from "effect";
import { ContributionChange } from "./domain/types.ts";
import { LocalVault, ShareReceipts } from "./storage/indexeddb.ts";
import { IpfsReservations } from "./storage/ipfs.ts";
import { VoteLedger } from "./storage/votes.ts";
import { CatalogLedger } from "./storage/catalog.ts";
import { BrowserMeshClient } from './platform/mesh.ts';
import { EmberNetwork } from "./transport/network.ts";
import { ArticleArchive } from "./application/archive.ts";
import { createCaptureModule } from "./platform/capture.ts";
import { installationIdentity } from "./platform/identity.ts";
import { createArticleInspector } from "./platform/inspection.ts";
import {PinningSettings} from './platform/pinning.ts';
import {PinningEndpoint, PinningToken} from './domain/pinning.ts';
import { ensureOffscreen } from './platform/offscreen-document.ts';

class BackgroundError extends Schema.TaggedError<BackgroundError>()(
  "BackgroundError",
  { message: Schema.String, cause: Schema.Unknown },
) {}
const failure = (cause: unknown) =>
  new BackgroundError({
    message:
      cause instanceof Error
        ? cause.message
        : "The background operation failed.",
    cause,
  });
const io = <A>(operation: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: operation, catch: failure });
const reject = (message: string) => Effect.fail(failure(new Error(message)));
const command = <const A extends string>(action: A) => ({
  target: Schema.Literals(["background"]),
  action: Schema.Literals([action]),
});
const id = Schema.String;
const messageSchema = Schema.Union([
  Schema.Struct(command("ACCEPT")),
  Schema.Struct(command("PINNING_CONFIG")),
  Schema.Struct({...command("PINNING_FILE"), id, operation: Schema.Literals(["status", "request", "refresh", "cancel", "forget"])}),
  Schema.Struct({...command("SAVE_PINNING"), endpoint: PinningEndpoint, token: PinningToken}),
  Schema.Struct(command("REMOVE_PINNING")),
  Schema.Struct(command("FORGET_PINNING_REQUESTS")),
  Schema.Struct({ ...command("CAPTURE"), tabId: Schema.Int }),
  Schema.Struct({ ...command("SAVE_PAGE"), tabId: Schema.Int }),
  Schema.Struct({
    ...command("CAPTURE_IMAGE_PIXELS"),
    captureToken: Schema.String,
  }),
  Schema.Struct({ ...command("DRAFT"), id }),
  Schema.Struct({ ...command("DISCARD"), id }),
  Schema.Struct({
    ...command("SAVE"),
    id,
    textOnly: Schema.optionalKey(Schema.Boolean),
    share: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ ...command("DISCARD_SHARE"), id }),
  Schema.Struct({...command("CATALOG"), url: Schema.String}),
  Schema.Struct({...command("LOCAL_CATALOG"), url: Schema.String}),
  Schema.Struct({ ...command("RATE"), id, value: Schema.Literals([1, -1]) }),
  Schema.Struct({ ...command("RATINGS"), id }),
  Schema.Struct({...command("LIBRARY"), url: Schema.optionalKey(Schema.String)}),
  Schema.Struct({ ...command("READ"), id }),
  Schema.Struct({ ...command("CONTRIBUTE"), id }),
  Schema.Struct({ ...command("STOP_FILE"), id }),
  Schema.Struct({ ...command("AUTO_CONTRIBUTE"), id, selectionId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/)) }),
  Schema.Struct({ ...command("CANCEL_AUTO"), id, selectionId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/)) }),
  Schema.Struct({...command("CONTRIBUTION_POLICY"), enabled: Schema.optionalKey(Schema.Boolean)}),
  Schema.Struct({ ...command("OPEN_COPY"), id }),
  Schema.Struct({
    ...command("DELETE"),
    id,
    source: Schema.Literals(["article", "reader", "writer", "mesh"]),
  }),
  Schema.Struct(command("CLEAR")),
  Schema.Struct(command("STOP_MESH")),
  Schema.Struct(command("RESET_CONTRIBUTIONS")),
]);
type Message = typeof messageSchema.Type;
/** WXT calls this explicitly; importing workflows never registers Chrome listeners. */
export function startBackground() {
  let storageReady: Promise<boolean> | undefined;
  const restrictStorage = () => storageReady ??= Effect.runPromise(io(() => chrome.storage.local.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'}))
    .pipe(Effect.match({onFailure: () => false, onSuccess: () => true}))).then(ready => {
      if (!ready) storageReady = undefined;
      return ready;
    });
  void restrictStorage();
  const pinning = new PinningSettings();
  const inspect = createArticleInspector();
  const mesh = new BrowserMeshClient();
  const contributions = new IpfsReservations();
  const archive = new ArticleArchive({
    network: new EmberNetwork({ identity: installationIdentity, ipfs: mesh }),
    contributions,
    copies: new LocalVault({retainedFiles: async () => (await contributions.list()).map(record => record.blobHash)}),
    catalog: new CatalogLedger(),
    votes: new VoteLedger(),
    receipts: new ShareReceipts(),
    inspect,
  });
  const openPage = (page: string, id: string, selected?: string) =>
    io(() =>
      chrome.tabs.create({
        url: chrome.runtime.getURL(`${page}.html?id=${encodeURIComponent(id)}${selected ? "&selected=" + selected : ""}`),
      }),
    );

  const capture = createCaptureModule({
    saveArticle: (article, options) => archive.saveEffect(article, options),
    openPage,
  });

  const contributionChanged = (operation: Effect.Effect<unknown, Error>, success: "stopped" | "removed" = "stopped", articleId?: string) => operation.pipe(
    Effect.onExit(exit => io(() => chrome.runtime.sendMessage({
      target: "reader", event: "CONTRIBUTIONS_CHANGED", state: Exit.isSuccess(exit) ? success : "unknown", ...(articleId ? {articleId} : {}),
    } satisfies typeof ContributionChange.Type)).pipe(Effect.asVoid, Effect.catch(() => Effect.void))),
  );

  const handle = Effect.fn("Background.handle")(function* (
    message: Message,
  ): Effect.fn.Return<unknown, Error> {
    if (message.action === "ACCEPT") {
      yield* io(() => chrome.storage.local.set({ accepted: true }));
      return true;
    }
    const { accepted } = yield* io(() => chrome.storage.local.get("accepted"));
    if (!accepted)
      return yield* reject("Open Ember Page before saving or sharing.");
    switch (message.action) {
      case "PINNING_FILE": return yield* pinning.requestEffect(yield* archive.pinningTargetEffect(message.id), message.operation);
      case "PINNING_CONFIG": return yield* pinning.readEffect();
      case "SAVE_PINNING": return yield* pinning.saveEffect(message);
      case "REMOVE_PINNING": return yield* pinning.removeEffect();
      case "FORGET_PINNING_REQUESTS": return yield* pinning.forgetRequestsEffect();
      case "CAPTURE":
      case "SAVE_PAGE":
        if (!(yield* io(restrictStorage))) return yield* reject("Browser storage access could not be restricted. Reopen Ember Page before capturing articles.");
        return yield* capture.captureEffect(message.tabId, {
          preview: message.action === "CAPTURE",
        });
      case "DRAFT":
        return yield* capture.draftEffect(message.id);
      case "DISCARD":
        return yield* capture.discardEffect(message.id);
      case "SAVE":
        return yield* capture.saveEffect(message.id, {
          share: message.share,
          textOnly: message.textOnly,
        });
      case "DISCARD_SHARE":
        yield* archive.discardShareEffect(message.id);
        return true;
      case "CATALOG":
        return yield* archive.browseEffect(message.url);
      case "LOCAL_CATALOG":
        return yield* archive.localCatalogEffect(message.url);
      case "RATE":
        return yield* archive.rateEffect(message.id, message.value);
      case "RATINGS":
        return yield* archive.ratingsEffect(message.id);
      case "LIBRARY":
        return yield* archive.libraryEffect(message.url);
      case "CONTRIBUTE":
        return yield* archive.contributeEffect(message.id);
      case "STOP_FILE":
        yield* contributionChanged(archive.stopFileEffect(message.id), "stopped", message.id);
        return true;
      case "CANCEL_AUTO":
        yield* archive.cancelAutoEffect(message.id, message.selectionId);
        return true;
      case "AUTO_CONTRIBUTE":
        return yield* archive.autoContributeEffect(message.id, message.selectionId);
      case "CONTRIBUTION_POLICY":
        return yield* message.enabled === false ? contributionChanged(archive.contributionPolicyEffect(false)) : archive.contributionPolicyEffect(message.enabled);
      case "READ":
        return yield* archive.readEffect(message.id);
      case "OPEN_COPY": {
        const selected = yield* archive.recordEffect(message.id);
        yield* openPage("reader", selected.id ?? selected.blobHash, crypto.randomUUID());
        return true;
      }
      case "DELETE":
        yield* message.source === "mesh"
          ? archive.removeEffect(message.id, message.source)
          : contributionChanged(archive.removeEffect(message.id, message.source), "removed", message.id);
        return true;
      case "CLEAR":
        yield* contributionChanged(archive.clearEffect(), "removed");
        return true;
      case "STOP_MESH":
        yield* contributionChanged(archive.pauseEffect());
        return true;
      case "RESET_CONTRIBUTIONS":
        yield* contributionChanged(archive.resetContributionsEffect());
        return true;
      case "CAPTURE_IMAGE_PIXELS":
        return yield* reject("Image capture requires its page session.");
    }
  });
  const listener = (
    input: unknown,
    sender: chrome.runtime.MessageSender,
    respond: (
      response: { ok: true; data: unknown } | { ok: false; error: string },
    ) => void,
  ) => {
    if (!Predicate.isObject(input) || input.target !== "background") return;
    if (
      input.action !== "CAPTURE_IMAGE_PIXELS" &&
      (sender.id !== chrome.runtime.id ||
        !sender.url?.startsWith(chrome.runtime.getURL("")))
    ) {
      respond({ ok: false, error: "This action must come from Ember Page." });
      return;
    }
    const workflow = Schema.decodeUnknownEffect(messageSchema)(input).pipe(
      Effect.mapError(() => failure(new Error("Invalid Ember Page action."))),
      Effect.flatMap((message) =>
        message.action === "CAPTURE_IMAGE_PIXELS"
          ? capture.pixelsEffect(message.captureToken, sender)
          : handle(message),
      ),
    );
    Effect.runPromise(workflow).then(
      (data) => respond({ ok: true, data }),
      (error) =>
        respond({
          ok: false,
          error: error instanceof Error ? error.message : "The action failed.",
        }),
    );
    return true;
  };
  chrome.runtime.onMessage.addListener(listener);
  const resumeContribution = () => {
    Effect.runPromise(ensureOffscreen()).catch(error => console.warn('Ember Page worker could not open:', error));
  };
  chrome.runtime.onStartup.addListener(resumeContribution);
  return () => {
    chrome.runtime.onMessage.removeListener(listener);
    chrome.runtime.onStartup.removeListener(resumeContribution);
  };
}

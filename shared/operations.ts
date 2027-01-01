import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { accountUsage } from "./usage-routing";
import { workImages } from "./work-images";
import { placementFields, type TaskPlatform } from "./host-assignment";
export { WORK_IMAGE_MIME_TYPES, MAX_WORK_IMAGES, MAX_WORK_IMAGE_BYTES, MAX_WORK_IMAGES_BYTES, type WorkImage } from "./work-images";
import { catalogModelSchema, providerEntrySchema, workerModeProvider, gradeSchema, workerGradeSchema, routeChoiceSchema, routePolicySchema, dispatchProjectId, projectRoutingSchema, projectExcludedProvidersSchema } from "./dispatch";
import { modelKeySchema, modelSpeedSchema, modelSpeedTierSchema, projectConfigurationId, projectConfigurationLabelsSchema, projectConfigurationName, workerSpeedSchema } from "./dispatch";

export const operationState = defineRpc({
  name: "board.operations",
  input: z.strictObject({ view: z.literal("setup").optional() }),
  output: z.object({
    catalog: z.array(catalogModelSchema),
    providers: z.array(providerEntrySchema),
    workerModeOverrides: z.record(workerModeProvider, z.string()).optional(),
    providerPolicyActive: z.literal(true).optional(),
    enforceWorkerRoutes: z.literal(true).optional(),
    requireFullWorkerAccess: z.literal(true).optional(),
    usage: z.array(accountUsage).optional(), displayUsage: z.array(accountUsage).optional(), usageRouting: z.boolean().optional(),
    coordinatorMode: z.object({ id: z.string(), label: z.string() }).nullable(),
    currentCoordinator: z.object({ id: z.string(), provider: z.string(), model: z.string().nullable() }).optional(),
    routing: routePolicySchema,
    routingProjectsUnavailable: z.literal(true).optional(),
    routingProjects: z.array(z.object({ id: dispatchProjectId, title: z.string(), path: z.string() })).optional(),
    projectRouting: projectRoutingSchema.optional(),
    projectConfigurations: projectConfigurationLabelsSchema.optional(),
    projectExcludedProviders: projectExcludedProvidersSchema.optional(),
    revision: z.number().int().nonnegative(),
  }),
});
export const setWorkerMode = defineRpc({
  name: "board.set-worker-mode",
  input: z.strictObject({ provider: workerModeProvider, modeId: z.string().min(1).max(256).nullable(),
    expectedRevision: z.number().int().nonnegative() }),
  output: z.object({ ok: z.boolean() }),
});
export const setProviderInclusion = defineRpc({
  name: "board.set-provider-inclusion",
  input: z.strictObject({
    provider: z.string().min(1).max(256), included: z.boolean(), expectedRevision: z.number().int().nonnegative(),
    projectId: dispatchProjectId.optional(),
  }),
  output: z.object({ ok: z.boolean() }),
});
const routingEdit = {
  candidates: z.array(routeChoiceSchema).max(12),
  expectedRevision: z.number().int().nonnegative(),
};
export const updateRouting = defineRpc({
  name: "board.update-routing",
  input: z.union([
    z.strictObject({ ...routingEdit, grade: gradeSchema }),
    z.strictObject({ ...routingEdit, projectId: dispatchProjectId, grade: workerGradeSchema }),
  ]),
  output: z.object({ ok: z.boolean() }),
});
export type RoutingEdit = z.input<typeof updateRouting.input>;
const configurationEdit = { projectId: dispatchProjectId, expectedRevision: routingEdit.expectedRevision };
export const changeProjectConfiguration = defineRpc({
  name: "board.change-project-configuration",
  input: z.discriminatedUnion("action", [
    z.strictObject({ ...configurationEdit, action: z.literal("create"), name: projectConfigurationName }),
    z.strictObject({ ...configurationEdit, action: z.literal("select"), id: projectConfigurationId.nullable() }),
    z.strictObject({ ...configurationEdit, action: z.literal("set-speed"), speed: workerSpeedSchema.nullable() }),
    z.strictObject({ ...configurationEdit, action: z.literal("set-model-speed"), model: modelKeySchema, speed: modelSpeedSchema.nullable() }),
  ]),
  output: z.object({ ok: z.boolean() }),
});
export type ProjectConfigurationChange = z.input<typeof changeProjectConfiguration.input>;
export const workerModelSpeedOptions = defineRpc({
  name: "board.worker-model-speed-options",
  input: z.strictObject({ projectId: dispatchProjectId, model: modelKeySchema }),
  output: z.object({ speeds: z.array(modelSpeedTierSchema) }),
});
export const setupCoordinator = defineRpc({
  name: "board.setup-coordinator",
  input: z.strictObject({
    replace: z.boolean(),
    skipHandoff: z.boolean().optional(),
    expectedCoordinator: z.string().nullable(),
    expectedRoute: routeChoiceSchema,
    expectedModeId: z.string().min(1).optional(),
    language: z.enum(["ko", "en"]).optional(),
    // Present when the person picked expectedRoute themselves: for this replacement only, or also as the next default.
    selection: z.enum(["once", "default"]).optional(),
  }),
  output: z.object({ sessionId: z.string(), workspaceId: z.string().nullable(), reused: z.boolean(), pinFailed: z.boolean().optional(),
    defaultSaved: z.boolean().optional() }),
});
// The coordinator a board replacement retired. The board never archives it on its own; Settings offers a button.
export const retiredCoordinatorState = defineRpc({
  name: "board.retired-coordinator",
  input: z.strictObject({}),
  output: z.object({
    retired: z.object({ id: z.string(), archivable: z.boolean(), reason: z.enum(["running", "waiting"]).optional() }).nullable(),
  }),
});
export const archiveRetiredCoordinator = defineRpc({
  name: "board.archive-retired-coordinator",
  input: z.strictObject({ sessionId: z.string().min(1).max(256) }),
  output: z.object({ ok: z.boolean() }),
});
export type RetiredCoordinator = NonNullable<z.output<typeof retiredCoordinatorState.output>["retired"]>;
export const coordinatorPinSettings = defineRpc({
  name: "board.coordinator-pin-settings",
  input: z.strictObject({}),
  output: z.object({
    enabled: z.boolean(),
    workspace: z.object({ id: z.string(), coordinator: z.string(), title: z.string(), pinned: z.boolean() }).nullable(),
  }),
});
export const setCoordinatorAutoPin = defineRpc({
  name: "board.set-coordinator-auto-pin",
  input: z.strictObject({ enabled: z.boolean() }),
  output: z.object({ ok: z.boolean() }),
});
export const pinCurrentCoordinator = defineRpc({
  name: "board.pin-current-coordinator",
  input: z.strictObject({ coordinator: z.string().min(1), workspaceId: z.string().min(1) }),
  output: z.object({ ok: z.boolean() }),
});
export type CoordinatorPinSettings = z.output<typeof coordinatorPinSettings.output>;
const messageFields = { coordinator: z.string().min(1).max(256), requestKey: z.string().min(12).max(96) };
export const askDigest = defineRpc({
  name: "board.request-digest",
  input: z.strictObject({ ...messageFields, language: z.enum(["ko", "en"]).optional(), handleBoardFacts: z.boolean().optional() }),
  output: z.object({ ok: z.boolean() }),
});
export const requestWork = defineRpc({
  name: "board.request-work",
  input: z.strictObject({
    ...messageFields,
    text: z.string().trim().max(24000),
    images: workImages.optional(),
    ...placementFields,
  }).refine(({text, images}) => !!text || !!images?.length, "Provide text or a photo."),
  output: z.object({ ok: z.boolean() }),
});

export function workPlacementText(platform?: TaskPlatform, host?: string) {
  return [platform && `platform: ${platform}`, host && `host: ${JSON.stringify(host)}`].filter(Boolean).join("\n");
}
export type Operations = z.output<typeof operationState.output>;

import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { Companion } from "@/companion/companion"
import { ApiNotFoundError, ConflictError, InvalidRequestError, UnknownError } from "../errors"
import { Authorization } from "../middleware/authorization"
import { described } from "./metadata"

export const CompanionApi = HttpApi.make("companion").add(
  HttpApiGroup.make("companion")
    .add(
      HttpApiEndpoint.get("list", "/companion", {
        success: described(Schema.Array(Companion.Info), "Companion profiles without private memory content"),
        error: UnknownError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "companion.list",
          summary: "List companion profiles",
          description: "List the existing companion identities available to Chat in both terminal and desktop clients.",
        }),
      ),
      HttpApiEndpoint.post("initialize", "/companion/initialize", {
        success: Companion.InitializeResult,
        error: [InvalidRequestError, ConflictError, ApiNotFoundError, UnknownError],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "companion.initialize",
          summary: "Initialize Chat",
          description:
            "Return the existing companion, or create a neutral companion and private workspace if none exists. Repeated calls reuse the same profile.",
        }),
      ),
      HttpApiEndpoint.post("create", "/companion", {
        payload: Companion.CreateInput,
        success: Companion.InitializeResult,
        error: [InvalidRequestError, ConflictError, ApiNotFoundError, UnknownError],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "companion.create",
          summary: "Create a companion",
          description:
            "Create a neutral companion, up to two in total. Supply a stable requestID to safely retry a request without using another place. Existing profiles are never replaced.",
        }),
      ),
      HttpApiEndpoint.get("get", "/companion/:id", {
        params: { id: Schema.String },
        success: Companion.Details,
        error: [InvalidRequestError, ConflictError, ApiNotFoundError, UnknownError],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "companion.get",
          summary: "Get companion settings",
          description: "Read companion profile, user notes and the actual registry Soul path.",
        }),
      ),
      HttpApiEndpoint.get("dreams", "/companion/:id/dreams", {
        params: { id: Schema.String },
        success: Companion.DreamDiary,
        error: [InvalidRequestError, ConflictError, ApiNotFoundError, UnknownError],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "companion.dreams",
          summary: "Read the companion's dream diary",
          description: "Read this companion's bounded, complete dream diary without starting a model or changing its sleep clock.",
        }),
      ),
      HttpApiEndpoint.patch("update", "/companion/:id", {
        params: { id: Schema.String },
        payload: Companion.UpdateInput,
        success: Companion.Details,
        error: [InvalidRequestError, ConflictError, ApiNotFoundError, UnknownError],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "companion.update",
          summary: "Update companion settings",
          description:
            "Update names, user notes, introduction state or the optional desktop dream model. Names may remain unset. userName cannot be combined with a complete user document. An explicit dreamModel enables dreams for this companion; null disables them. Omitted settings do not change.",
        }),
      ),
    )
    .middleware(Authorization),
)

import { lazy } from "react"
import { cardRegistry, type CardComponent } from "../lib/card-registry"

function register(type: string, load: () => Promise<CardComponent>) {
  cardRegistry.register(type, lazy(async () => ({ default: await load() })))
}

register("map-card", () => import("../components/card/cards/map-card").then((module) => module.MapCard))
register("cite-card", () => import("../components/card/cards/cite-card").then((module) => module.CitationCard))
register("diff-card", () => import("../components/card/cards/diff-card").then((module) => module.DiffCard))
register("patch-card", () => import("../components/card/cards/patch-card").then((module) => module.PatchCard))

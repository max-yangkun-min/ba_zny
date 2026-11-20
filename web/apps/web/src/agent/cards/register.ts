import { lazy } from "react"
import { cardRegistry, type CardComponent } from "../lib/card-registry"

function register(type: string, load: () => Promise<CardComponent>) {
  cardRegistry.register(type, lazy(async () => ({ default: await load() })))
}

register("kill-chain-card", () => import("../components/card/cards/kill-chain-card").then((module) => module.KillChainCard))
register("shopping-list-card", () => import("../components/card/cards/shopping-list-card").then((module) => module.ShoppingListCard))
register("product-recommendation-card", () => import("../components/card/cards/product-recommendation-card").then((module) => module.ProductRecommendationCard))
register("order-status-card", () => import("../components/card/cards/order-status-card").then((module) => module.OrderStatusCard))
register("map-card", () => import("../components/card/cards/map-card").then((module) => module.MapCard))
register("cite-card", () => import("../components/card/cards/cite-card").then((module) => module.CitationCard))
register("diff-card", () => import("../components/card/cards/diff-card").then((module) => module.DiffCard))
register("patch-card", () => import("../components/card/cards/patch-card").then((module) => module.PatchCard))
register("experience-card-with-options", () => import("../components/card/cards/experience-card-with-options").then((module) => module.ExperienceCardWithOptions))
register("simulation-event-card", () => import("../components/card/cards/simulation-event-card").then((module) => module.SimulationEventCard))
register("damage-effect-card", () => import("../components/card/cards/damage-effect-card").then((module) => module.DamageEffectCard))
register("survival-effect-card", () => import("../components/card/cards/survival-effect-card").then((module) => module.SurvivalEffectCard))
register("comprehensive-analysis-card", () => import("../components/card/cards/comprehensive-analysis-card").then((module) => module.ComprehensiveAnalysisCard))
register("reflection-optimization-card", () => import("../components/card/cards/reflection-optimization-card").then((module) => module.ReflectionOptimizationCard))
register("counter", () => import("../components/card/cards/counter").then((module) => module.Counter))
register("resolution-modifications-card", () => import("../components/card/cards/resolution-modifications-card").then((module) => module.ResolutionModificationsCard))
register("execution-order-card", () => import("../components/card/cards/execution-order-card").then((module) => module.ExecutionOrderCard))
register("resolution-summary-card", () => import("../components/card/cards/resolution-summary-card").then((module) => module.ResolutionSummaryCard))
register("gis-conflict-detection", () => import("../components/card/cards/conflict-detection-card").then((module) => module.ConflictDetectionCard))
register("travel-itinerary-card", () => import("../components/card/cards/travel-itinerary-card").then((module) => module.TravelItineraryCard))
register("travel-plan", () => import("../components/card/cards/travel-itinerary-card").then((module) => module.TravelItineraryCard))
register("destination-card", () => import("../components/card/cards/destination-card").then((module) => module.DestinationCard))
register("flight-card", () => import("../components/card/cards/flight-card").then((module) => module.FlightCard))
register("hotel-card", () => import("../components/card/cards/hotel-card").then((module) => module.HotelCard))
register("attraction-card", () => import("../components/card/cards/attraction-card").then((module) => module.AttractionCard))
register("restaurant-card", () => import("../components/card/cards/restaurant-card").then((module) => module.RestaurantCard))

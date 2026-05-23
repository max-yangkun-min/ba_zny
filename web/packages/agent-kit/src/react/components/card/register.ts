import { cardRegistry } from "../../lib/card-registry"
import { AttractionCard } from "./cards/attraction-card"
import { CitationCard } from "./cards/cite-card"
import { ComprehensiveAnalysisCard } from "./cards/comprehensive-analysis-card"
import { ConflictDetectionCard } from "./cards/conflict-detection-card"
import { Counter } from "./cards/counter"
import { DamageEffectCard } from "./cards/damage-effect-card"
import { DestinationCard } from "./cards/destination-card"
import { DiffCard } from "./cards/diff-card"
import { ExecutionOrderCard } from "./cards/execution-order-card"
import { ExperienceCardWithOptions } from "./cards/experience-card-with-options"
import { FlightCard } from "./cards/flight-card"
import { HotelCard } from "./cards/hotel-card"
import { KillChainCard } from "./cards/kill-chain-card"
import { MapCard } from "./cards/map-card"
import { OrderStatusCard } from "./cards/order-status-card"
import { PatchCard } from "./cards/patch-card"
import { ProductRecommendationCard } from "./cards/product-recommendation-card"
import { ReflectionOptimizationCard } from "./cards/reflection-optimization-card"
import { ResolutionModificationsCard } from "./cards/resolution-modifications-card"
import { ResolutionSummaryCard } from "./cards/resolution-summary-card"
import { RestaurantCard } from "./cards/restaurant-card"
import { ShoppingListCard } from "./cards/shopping-list-card"
import { SimulationEventCard } from "./cards/simulation-event-card"
import { SurvivalEffectCard } from "./cards/survival-effect-card"
import { TravelItineraryCard } from "./cards/travel-itinerary-card"

// Kill chain
cardRegistry.register("kill-chain-card", KillChainCard)

// Shopping
cardRegistry.register("shopping-list-card", ShoppingListCard)
cardRegistry.register("product-recommendation-card", ProductRecommendationCard)
cardRegistry.register("order-status-card", OrderStatusCard)

// Map
cardRegistry.register("map-card", MapCard)

// Citation
cardRegistry.register("cite-card", CitationCard)

// Diff & Patch
cardRegistry.register("diff-card", DiffCard)
cardRegistry.register("patch-card", PatchCard)

// Experience
cardRegistry.register("experience-card-with-options", ExperienceCardWithOptions)

// Simulation
cardRegistry.register("simulation-event-card", SimulationEventCard)
cardRegistry.register("damage-effect-card", DamageEffectCard)
cardRegistry.register("survival-effect-card", SurvivalEffectCard)
cardRegistry.register("comprehensive-analysis-card", ComprehensiveAnalysisCard)
cardRegistry.register("reflection-optimization-card", ReflectionOptimizationCard)

// Counter
cardRegistry.register("counter", Counter)

// Resolution
cardRegistry.register("resolution-modifications-card", ResolutionModificationsCard)
cardRegistry.register("execution-order-card", ExecutionOrderCard)
cardRegistry.register("resolution-summary-card", ResolutionSummaryCard)

// GIS conflict detection
cardRegistry.register("gis-conflict-detection", ConflictDetectionCard)

// Travel
cardRegistry.register("travel-itinerary-card", TravelItineraryCard)
cardRegistry.register("travel-plan", TravelItineraryCard)
cardRegistry.register("destination-card", DestinationCard)
cardRegistry.register("flight-card", FlightCard)
cardRegistry.register("hotel-card", HotelCard)
cardRegistry.register("attraction-card", AttractionCard)
cardRegistry.register("restaurant-card", RestaurantCard)

export interface F2T2EACard {
  metadata: {
    id: string
    version: string
    created_at: string
    updated_at: string
    classification: string
    target_id: string
    target_name: string
    target_type: "fixed" | "mobile" | "time_sensitive"
    priority: 1 | 2 | 3 | 4 | 5
  }

  kill_chain: {
    find: {
      primary_method: {
        platform: string
        capability: string
        coverage: string
      }
      backup_method?: {
        platform: string
        capability: string
        trigger_condition: string
      }
      estimated_time: number
      confidence_level: number
      status: KillChainStatus
    }

    fix: {
      accuracy_requirement: string
      positioning_method: {
        primary: string
        secondary?: string
      }
      update_frequency: number
      coordinate_system: string
      status: KillChainStatus
    }

    track: {
      tracking_platform: string
      tracking_mode: "continuous" | "intermittent"
      handover_procedure: {
        from_unit: string
        to_unit: string
        handover_criteria: string
      }
      track_quality_metrics: {
        update_rate: number
        accuracy: string
        latency: number
      }
      status: KillChainStatus
    }

    target: {
      engagement_criteria: string[]
      authorization_level: string
      roe_compliance: {
        checks: string[]
        verified: boolean
      }
      targeting_solution: {
        method: string
        accuracy: string
        computed_at: string
      }
      status: KillChainStatus
    }

    engage: {
      strike_platform: {
        unit: string
        callsign: string
        location: string
      }
      weapon_selection: {
        type: string
        quantity: number
        fuze_setting?: string
      }
      engagement_mode: "salvo" | "sequential" | "saturation"
      tot: string
      execution_window: {
        start: string
        end: string
      }
      status: KillChainStatus
    }

    assess: {
      bda_methods: {
        primary: string
        secondary: string[]
      }
      assessment_timeline: {
        initial: number
        detailed: number
      }
      success_indicators: string[]
      damage_categories: {
        physical: number
        functional: number
        target_system: number
      }
      status: KillChainStatus
    }
  }

  restrike_plan: {
    trigger_conditions: string[]
    reserved_resources: {
      platform: string
      weapons: {
        type: string
        quantity: number
      }[]
    }
    execution_method: string
    decision_authority: string
  }

  risk_management: {
    identified_risks: {
      category: "operational" | "technical" | "political" | "environmental"
      description: string
      probability: "high" | "medium" | "low"
      impact: "high" | "medium" | "low"
      mitigation: string
    }[]
    constraints: {
      weather_limits: string
      roe_restrictions: string[]
      time_constraints: string
      resource_limitations: string[]
    }
    contingency_plans: {
      scenario: string
      response: string
      trigger: string
    }[]
  }

  execution_status: {
    overall_status: "planning" | "ready" | "executing" | "completed" | "aborted"
    current_phase: string
    phase_progress: number
    last_update: string
    updates_log: {
      timestamp: string
      phase: string
      status: string
      notes: string
      operator: string
    }[]
  }
}

export enum KillChainStatus {
  NOT_STARTED = "not_started",
  IN_PROGRESS = "in_progress",
  COMPLETED = "completed",
  FAILED = "failed",
  SKIPPED = "skipped",
}

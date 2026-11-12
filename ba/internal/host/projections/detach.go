package projections

import (
	"bytes"
	"reflect"
)

// DetachTurns copies a selected projection page before leaving its owning
// actor. Strings stay shared because they are immutable; maps, slices and
// pointers must not be retained while the reducer processes the next record.
// Projection payloads originate from JSON and therefore have no cycles.
func DetachTurns(turns []TurnProjection) []TurnProjection {
	return detachProjectionValue(reflect.ValueOf(turns)).Interface().([]TurnProjection)
}

func detachProjectionValue(value reflect.Value) reflect.Value {
	switch value.Kind() {
	case reflect.Pointer, reflect.Interface:
		if value.IsNil() {
			return reflect.Zero(value.Type())
		}
		if value.Kind() == reflect.Interface {
			out := reflect.New(value.Type()).Elem()
			out.Set(detachProjectionValue(value.Elem()))
			return out
		}
		out := reflect.New(value.Type().Elem())
		out.Elem().Set(detachProjectionValue(value.Elem()))
		return out
	case reflect.Map:
		if value.IsNil() {
			return reflect.Zero(value.Type())
		}
		out := reflect.MakeMapWithSize(value.Type(), value.Len())
		iter := value.MapRange()
		for iter.Next() {
			out.SetMapIndex(iter.Key(), detachProjectionValue(iter.Value()))
		}
		return out
	case reflect.Slice:
		if value.IsNil() {
			return reflect.Zero(value.Type())
		}
		out := reflect.MakeSlice(value.Type(), value.Len(), value.Len())
		if value.Type().Elem().Kind() == reflect.Uint8 {
			reflect.Copy(out, value)
			return out
		}
		for i := 0; i < value.Len(); i++ {
			out.Index(i).Set(detachProjectionValue(value.Index(i)))
		}
		return out
	case reflect.Struct:
		out := reflect.New(value.Type()).Elem()
		out.Set(value)
		// Private wire spelling is not traversable through reflection. These are
		// the only private reference fields in the projection wire types.
		switch v := value.Interface().(type) {
		case TurnProjection:
			v.firstTokenDeliveryRaw = bytes.Clone(v.firstTokenDeliveryRaw)
			v.savedRatioRaw = bytes.Clone(v.savedRatioRaw)
			out.Set(reflect.ValueOf(v))
		case ContentBlock:
			v.contentRaw = bytes.Clone(v.contentRaw)
			out.Set(reflect.ValueOf(v))
		}
		for i := 0; i < value.NumField(); i++ {
			if value.Type().Field(i).IsExported() {
				out.Field(i).Set(detachProjectionValue(value.Field(i)))
			}
		}
		return out
	default:
		return value
	}
}

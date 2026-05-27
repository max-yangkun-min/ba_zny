export interface City {
  id: string
  name: string
  lat: number
  lng: number
}

export const CITIES: City[] = [
  { id: "hangzhou", name: "杭州", lat: 30.2741, lng: 120.1551 },
  { id: "ningbo", name: "宁波", lat: 29.8683, lng: 121.544 },
  { id: "wenzhou", name: "温州", lat: 27.9939, lng: 120.6993 },
  { id: "shaoxing", name: "绍兴", lat: 30.03, lng: 120.5853 },
  { id: "jiaxing", name: "嘉兴", lat: 30.7522, lng: 120.75 },
  { id: "huzhou", name: "湖州", lat: 30.8674, lng: 120.1029 },
  { id: "jinhua", name: "金华", lat: 29.0784, lng: 119.6473 },
  { id: "taizhou", name: "台州", lat: 28.6561, lng: 121.4208 },
  { id: "quzhou", name: "衢州", lat: 28.9706, lng: 118.8594 },
  { id: "lishui", name: "丽水", lat: 28.4517, lng: 119.9218 },
  { id: "zhoushan", name: "舟山", lat: 29.9853, lng: 122.2072 },
]

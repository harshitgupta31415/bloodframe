export const config={
  "slug": "bloodframe",
  "fields": [
    {
      "id": "left",
      "label": "Orders · left CSV",
      "value": "customer,order,amount\n7,001,35\n2,002,14\n7,003,50\n,004,10",
      "kind": "text",
      "rows": 5
    },
    {
      "id": "right",
      "label": "Customers · right CSV",
      "value": "id,name\n7,Nova\n7,Atlas\n3,Orion",
      "kind": "text",
      "rows": 4
    },
    {
      "id": "key",
      "label": "Left key",
      "value": "customer",
      "kind": "line"
    },
    {
      "id": "rightKey",
      "label": "Right key",
      "value": "id",
      "kind": "line"
    },
    {
      "id": "how",
      "label": "Rows to keep",
      "value": "left",
      "kind": "select",
      "options": [
        [
          "left",
          "All left rows"
        ],
        [
          "inner",
          "Matches only"
        ],
        [
          "anti",
          "Unmatched only"
        ]
      ]
    }
  ]
}

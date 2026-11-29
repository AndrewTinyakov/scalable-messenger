package messaging

import (
	"encoding/json"
	"fmt"
)

type LatestControl uint

const (
	LatestControlRevoke LatestControl = iota
	LatestControlClose
)

// Value returns the value of the enum.
func (op LatestControl) Value() any {
	if op >= LatestControl(len(LatestControlValues)) {
		return nil
	}
	return LatestControlValues[op]
}

var LatestControlValues = []any{"REVOKE", "CLOSE"}
var ValuesToLatestControl = map[any]LatestControl{
	LatestControlValues[LatestControlRevoke]: LatestControlRevoke,
	LatestControlValues[LatestControlClose]:  LatestControlClose,
}

func (op *LatestControl) UnmarshalJSON(raw []byte) error {
	var value *string
	if err := json.Unmarshal(raw, &value); err != nil {
		return err
	}
	if value == nil {
		return fmt.Errorf("LatestControl must be a string")
	}
	decoded, ok := ValuesToLatestControl[*value]
	if !ok {
		return fmt.Errorf("invalid LatestControl: %q", *value)
	}
	*op = decoded
	return nil
}

func (op LatestControl) MarshalJSON() ([]byte, error) {
	return json.Marshal(op.Value())
}

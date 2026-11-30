package protocol

import (
	"errors"
	"strings"
)

func validateSendFrame(f Frame) error {
	if (f.ChatID == "") == (f.RecipientID == "") ||
		(f.ChatID != "" && !ValidULID(f.ChatID)) ||
		(f.RecipientID != "" && !ValidULID(f.RecipientID)) ||
		!ValidULID(f.RequestID) || strings.TrimSpace(f.Body) == "" || len([]rune(f.Body)) > 4000 || f.Kind != "" || f.Sequence != "" || f.Epoch != "" || f.StreamID != "" || f.LastAppliedSequence != "" {
		return errors.New("invalid send")
	}
	return nil
}

const (
	MaxSendBatchItems = 16
	MinSendBatchItems = 8
)

func validateSendBatchFrame(f Frame) error {
	if (f.ChatID == "") == (f.RecipientID == "") ||
		(f.ChatID != "" && !ValidULID(f.ChatID)) ||
		(f.RecipientID != "" && !ValidULID(f.RecipientID)) ||
		len(f.Items) < 1 || len(f.Items) > MaxSendBatchItems ||
		f.RequestID != "" || f.Body != "" || f.Kind != "" || f.Sequence != "" || f.Epoch != "" || f.StreamID != "" || f.LastAppliedSequence != "" {
		return errors.New("invalid send batch")
	}
	seen := make(map[string]struct{}, len(f.Items))
	for _, item := range f.Items {
		if err := validateSendItem(item, f.ChatID != ""); err != nil {
			return err
		}
		if _, repeated := seen[item.RequestID]; repeated {
			return errors.New("duplicate request in send batch")
		}
		seen[item.RequestID] = struct{}{}
	}
	return nil
}

func validateSendItem(item SendItem, existingChat bool) error {
	forwarded := item.ForwardFromChatID != "" || item.ForwardFromMsgID != ""
	if !ValidULID(item.RequestID) || strings.TrimSpace(item.Body) == "" || len([]rune(item.Body)) > 4000 {
		return errors.New("invalid send batch item")
	}
	if item.ReplyToMessageID != "" && (!ValidULID(item.ReplyToMessageID) || !existingChat || forwarded) {
		return errors.New("invalid send batch reply")
	}
	if forwarded && (!ValidULID(item.ForwardFromChatID) || !ValidULID(item.ForwardFromMsgID) || !existingChat) {
		return errors.New("invalid send batch forward")
	}
	return nil
}

func validateSubscribeFrame(f Frame) error {
	if f.RecipientID != "" || f.RequestID != "" || f.Body != "" || f.Sequence != "" {
		return errors.New("invalid subscribe")
	}
	if !validSubscription(Subscription{f.ChatID, f.Kind, f.Epoch, f.StreamID, f.LastAppliedSequence}) {
		return errors.New("invalid subscribe")
	}
	return nil
}

func validateSubscribeManyFrame(f Frame) error {
	if f.ChatID != "" || f.Kind != "" || f.RecipientID != "" || f.RequestID != "" || f.Body != "" || f.Sequence != "" || f.Epoch != "" || f.StreamID != "" || f.LastAppliedSequence != "" || len(f.Subscriptions) < 1 || len(f.Subscriptions) > 10 {
		return errors.New("invalid subscribe batch")
	}
	seen := make(map[string]struct{}, len(f.Subscriptions))
	for _, subscription := range f.Subscriptions {
		if !validSubscription(subscription) {
			return errors.New("invalid subscribe batch entry")
		}
		if _, exists := seen[subscription.ChatID]; exists {
			return errors.New("duplicate chat in subscribe batch")
		}
		seen[subscription.ChatID] = struct{}{}
	}
	return nil
}

func validateUnsubscribeFrame(f Frame) error {
	if !ValidULID(f.ChatID) || f.Kind != "" || f.RecipientID != "" || f.RequestID != "" || f.Body != "" || f.Sequence != "" || f.Epoch != "" || f.StreamID != "" || f.LastAppliedSequence != "" {
		return errors.New("invalid unsubscribe")
	}
	return nil
}

func validateAppliedFrame(f Frame) error {
	if !ValidULID(f.ChatID) || !validSequence(f.Sequence) {
		return errors.New("invalid applied position")
	}
	if f.Kind != "" || f.RecipientID != "" || f.RequestID != "" || f.Body != "" || f.LastAppliedSequence != "" {
		return errors.New("invalid applied frame")
	}
	if (f.Epoch == "") != (f.StreamID == "") {
		return errors.New("incomplete Redis cursor")
	}
	return nil
}

func validateDismissedFrame(f Frame) error {
	if !ValidULID(f.ChatID) || !validSequence(f.Sequence) || f.Sequence == "0" || f.Kind != "" || f.RecipientID != "" || f.RequestID != "" || f.Body != "" || f.Epoch != "" || f.StreamID != "" || f.LastAppliedSequence != "" {
		return errors.New("invalid dismissed frame")
	}
	return nil
}

func validateReceivedMessageFrame(f Frame) error {
	if !ValidULID(f.ChatID) || !validSequence(f.Sequence) || f.Sequence == "0" || f.Kind != "" || f.RecipientID != "" || f.RequestID != "" || f.Body != "" || f.Epoch != "" || f.StreamID != "" || f.LastAppliedSequence != "" {
		return errors.New("invalid received message frame")
	}
	return nil
}

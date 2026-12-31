package protocol

import (
	"bytes"
	"encoding/binary"
	"strings"
	"testing"
)

func TestFrameRoundTrip(t *testing.T) {
	var buf bytes.Buffer
	req := Request{ReqID: "r1", Op: OpRun, Payload: []byte(`{"code":"x"}`), Token: "tok"}
	if err := WriteMessage(&buf, req); err != nil {
		t.Fatalf("WriteMessage request: %v", err)
	}
	var gotReq Request
	if err := ReadMessage(&buf, &gotReq); err != nil {
		t.Fatalf("ReadMessage request: %v", err)
	}
	if gotReq.ReqID != req.ReqID || gotReq.Op != req.Op || string(gotReq.Payload) != string(req.Payload) || gotReq.Token != req.Token {
		t.Fatalf("request mismatch: got %+v want %+v", gotReq, req)
	}

	resp := Response{ReqID: "r1", OK: true, Payload: []byte(`{"x":1}`)}
	if err := WriteMessage(&buf, resp); err != nil {
		t.Fatalf("WriteMessage response: %v", err)
	}
	var gotResp Response
	if err := ReadMessage(&buf, &gotResp); err != nil {
		t.Fatalf("ReadMessage response: %v", err)
	}
	if gotResp.ReqID != resp.ReqID || !gotResp.OK || string(gotResp.Payload) != string(resp.Payload) {
		t.Fatalf("response mismatch: got %+v want %+v", gotResp, resp)
	}
}

func TestReadMessageRejectsBadLengths(t *testing.T) {
	for _, n := range []uint32{0, MaxFrameBytes + 1} {
		var buf bytes.Buffer
		if err := binary.Write(&buf, binary.BigEndian, n); err != nil {
			t.Fatal(err)
		}
		var req Request
		if err := ReadMessage(&buf, &req); err == nil {
			t.Errorf("length %d: expected error", n)
		}
	}
}

func TestWriteMessageRejectsOversize(t *testing.T) {
	huge := Request{ReqID: "r", Op: OpPing, Token: strings.Repeat("a", MaxFrameBytes)}
	var buf bytes.Buffer
	if err := WriteMessage(&buf, huge); err == nil {
		t.Fatal("expected oversize frame error")
	}
}

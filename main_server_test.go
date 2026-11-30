//go:build !js

package main

import (
	"net/http/httptest"
	"testing"
)

func TestIsAllowedOrigin(t *testing.T) {
	cases := []struct {
		origin string
		host   string
		want   bool
	}{
		{"", "localhost:8080", true},
		{"http://localhost:8080", "localhost:8080", true},
		{"http://localhost:8080", "192.168.1.15:8080", true},
		{"http://127.0.0.1:51234", "192.168.1.15:8080", true},
		{"http://192.168.1.15:8080", "192.168.1.15:8080", true},
		{"http://10.0.0.5:8080", "192.168.1.15:8080", true},
		{"http://my-pc.local:8080", "192.168.1.15:8080", true},
		{"https://soundtabletennis.com", "localhost:8080", true},
		{"https://SoundTableTennis.com", "localhost:8080", true},
		{"https://www.soundtabletennis.com", "localhost:8080", true},
		{"https://game.example.com", "game.example.com", true},
		{"https://evil.example.com", "localhost:8080", false},
		{"http://soundtabletennis.com.evil.example", "localhost:8080", false},
		{"http://8.8.8.8", "localhost:8080", false},
		{"null", "localhost:8080", false},
		{"file://", "localhost:8080", false},
	}
	for _, c := range cases {
		r := httptest.NewRequest("GET", "/ws", nil)
		r.Host = c.host
		if c.origin != "" {
			r.Header.Set("Origin", c.origin)
		}
		if got := isAllowedOrigin(r); got != c.want {
			t.Errorf("isAllowedOrigin(origin=%q, host=%q) = %v, want %v", c.origin, c.host, got, c.want)
		}
	}
}

func TestIsClientMessageAllowed(t *testing.T) {
	for _, typ := range []string{"action", "ping"} {
		if !isClientMessageAllowed(typ) {
			t.Errorf("%q should be allowed", typ)
		}
	}
	for _, typ := range []string{"error", "init", "pong", "opponent_joined", "opponent_left",
		"opponent_disconnected", "opponent_reconnected", ""} {
		if isClientMessageAllowed(typ) {
			t.Errorf("%q should be rejected", typ)
		}
	}
}
